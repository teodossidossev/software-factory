// The run queue: one order of the planned tickets of every workspace, a limit of jobs that
// run at once (max_running) and the scheduler of sf serve that starts the next queued ticket by
// itself when a slot is free. QueueStore (src/queue-store.ts) reads and writes <state>/queue.json;
// RunQueue changes it and runs the passes, all one at a time on one promise chain. A ticket leaves
// queue.json before its start, and Execution.start refuses a second job of a ticket (job_exists)
// under its lock: the scheduler never starts a ticket twice, across concurrent events and restarts
// alike. The limit gates only the starts the queue makes itself (Execution.start with queued); a
// start by hand always goes, and its job counts as running here too.
// A job parked on a usage limit (waiting_limit) holds its slot and holds the queue: while any
// job is parked the scheduler starts nothing (the limit hold, computed, never stored; releasing the
// hold by hand does not end it). One timer at the earliest reset of the parked jobs applies the rule
// of queue.json's on_limit to each job whose reset has passed, in park order: resume-then-queue
// resumes it, resume-only resumes it and holds the queue by hand, wait only marks it (the user
// resumes) and holds the queue by hand.
// With planCheck the scheduler starts a queued ticket only when the Task check of its current
// Task file is ready or not needed, or its entry is forced (Start anyway);
// otherwise the entry stays in place and its row says why. A pass asks for the check of an entry
// that nothing else holds and whose plan has none (onUnchecked). With planApproval, an entry whose
// workspace requires plan approval also waits, forced or not, for the approval of its saved Task file.
// A queued ticket with builds_on (src/builds-on.ts) also waits for the ticket it builds on: until
// that ticket's job has a prepared commit to build on, or the ticket is merged.
// A start that cannot fetch its base (fetch_failed: the network is gone) leaves no job (the start
// removes the record it made) and puts its entry back in its place with retry_at and retries: the
// entry is passed over until retry_at (5 minutes after the first failure, then 10, then every 15,
// without end: removing the entry stops it), and the reset timer also wakes at the earliest
// retry_at. One notification at the first failure. Every other start error fails as before.
// With auto_queue, a ticket whose plan is ready joins by itself (addByItself, src/queue-by-itself.ts).
// With resourceCheck, a busy machine stops every queued start (src/machine-resources.ts).
import { dirname } from 'node:path';
import { buildsOnCommit } from './builds-on.js';
import { taskStartBranch } from './continues.js';
import { FactoryError } from './errors.js';
import type { Execution } from './execution.js';
import { type Job, type JobState, type JobStore, now, runningJobs, TERMINAL_STATES } from './jobs.js';
import { type QueueResourceCheck, QueueResourceGate } from './machine-resources.js';
import { limitResetNotification, type Notification, type NotifyModeOf } from './notify.js';
import { type ByItself, type ByItselfDeps, lookByItself, RemovedStore, sameTicket } from './queue-by-itself.js';
import { dependenciesMerged, type DependencyLookup } from './queue-dependencies.js';
import { PLAN_APPROVAL_REQUIRED } from './plan-approval.js';
import { type PlanApprovalCheck, type PlanCheckOf, PLAN_NOT_CHECKED, planHold, startHold } from './queue-plan.js';
import { jobOf, lookTask, lookWorkspace, QueueReads } from './queue-reads.js';
import { fetchRetryNotification, RETRY_CODE, retryDelayMs, retryPending } from './queue-retry.js';
import {
  checkPosition, checkRef, insert, MAX_RUNNING, MIN_RUNNING, ON_LIMIT_RULES, type OnLimitRule, type QueueEntry, type QueueError, type QueueFile, type QueueStore, queuedIndex,
} from './queue-store.js';
import { resolveWorkspace, type Workspace, workspaceNotifyMode } from './registry.js';
import type { DependencyRow, Setup } from './setup.js';
import { taskSha256 } from './task-check.js';
import { isDraft, landsAfter, parseFrontMatter, readTask, TASK_DIR, taskBuildsOn, type TicketRef } from './task-file.js';
import type { TicketHistory } from './ticket-history.js';

// queue.json's format and store live in src/queue-store.ts, the plan check of an entry in
// src/queue-plan.ts; re-exported for the queue's users.
export { DEFAULT_ON_LIMIT, MAX_RUNNING, MIN_RUNNING, ON_LIMIT_RULES, type OnLimitRule, QUEUE_FILE, type QueueEntry, type QueueError, type QueueFile, QueueStore } from './queue-store.js';
export type { PlanApprovalCheck, PlanCheck } from './queue-plan.js';
// How often a pass runs again while a queued ticket waits for a dependency and a slot is free, to
// see merges done on the Git host.
export const DEPENDENCY_RECHECK_MS = 5 * 60_000;
// How soon a parked job whose reset passed and whose step failed inside the factory is tried again.
export const LIMIT_RECHECK_MS = 60_000;

// Whether an event of a job asks for a pass now: a state change, or an announce of a job whose
// recorded merge request is merged (sf mr merge, the dashboard's Merge, a merge sf mr status found),
// so a ticket that lands after it starts without waiting for the timer. Any other announce (an open
// or closed merge request, none, a notification) asks for none.
export function passWanted(job: Job, from: JobState | null): boolean {
  return from !== job.state || job.mr?.state === 'merged';
}

// The hold by hand that resume-only and wait leave after a reset.
export const LIMIT_RESET_HOLD_REASON = 'usage limit reset; release the queue to go on';

// The jobs parked on a usage limit, in park order (paused.at).
export function parkedJobs(jobs: Job[]): Job[] {
  return jobs.filter((job) => job.state === 'waiting_limit').sort((a, b) => (a.paused?.at ?? '').localeCompare(b.paused?.at ?? ''));
}

// The parked jobs the reset timer still waits for: those whose reset was not handled under wait.
function timedJobs(jobs: Job[]): Job[] {
  return parkedJobs(jobs).filter((job) => job.limit !== undefined && job.limit.reset_seen !== true);
}

// A queued ticket as the queue shows it: its 1-based position, the tickets it lands after that are
// not merged yet and the ticket it builds on while it cannot build on it yet (with their dependency
// states, each ticket once), whether it is forced by hand, why its plan holds it (its approval first,
// forced or not: startHold) or why the plan revision forced it (null when approved or not required, and
// ready, forced by hand, or no plan check) and, after a start that could not fetch,
// its next try while it is ahead (passed over until at; null otherwise: once due, the entry waits
// as any other).
export interface QueueRow {
  workspace: string;
  ticket: string;
  position: number;
  queued_at: string;
  waits_for: DependencyRow[];
  force: boolean;
  plan_reason: string | null;
  retry: { code: typeof RETRY_CODE; at: string; retries: number } | null;
}

export interface QueueView {
  max_running: number;
  // The running jobs of every workspace, whoever started them.
  running: number;
  held: boolean;
  hold_reason: string | null;
  // The rule at a usage limit's reset.
  on_limit: OnLimitRule;
  // The limit hold: the parked jobs and the earliest reset the timer waits for (null when
  // every parked job's reset passed under wait); null when no job is parked.
  limit_hold: { parked: number; resets_at: string | null } | null;
  entries: QueueRow[];
  errors: QueueError[];
  // The first entry that waits for nothing, whose plan does not hold it and whose next try (if
  // any) is due, or null.
  next: TicketRef | null;
  // The next line with the resource gate's words (QueueResourceGate.view); resource_blocked while a
  // busy machine holds next back.
  next_text?: string;
  resource_blocked?: true;
}

export interface RunQueueOptions {
  // Called after a pass that changed the queue, started a job or changed the resource gate's words
  // (sf serve: the dashboard's refreshSetup); never throws.
  onChange?: () => void;
  // The workspace of a ticket; resolveWorkspace by default.
  resolve?: (name: string) => Promise<Workspace>;
  // DEPENDENCY_RECHECK_MS by default (tests).
  recheckMs?: number;
  // The clock of the reset timer and of the next try of a start that could not fetch; Date.now by
  // default (tests).
  clock?: () => number;
  // Sends the one notification of a reset and the one of a start that could not fetch (sf serve:
  // sendNotification); never throws.
  notify?: (notification: Notification) => Promise<unknown>;
  // A workspace's notify setting, for the notification of a start that could not fetch;
  // workspaceNotifyMode by default.
  notifyMode?: NotifyModeOf;
  // The Task check of a queued ticket, given its entry (and in a view the look's reads); without it every plan counts as ready.
  planCheck?: PlanCheckOf;
  // The plan approval of a queued ticket's saved Task file, before its plan check, forced or not
  // (sf serve, sf health: checkPlanApproval); rejects with plan_approval_required where it is missing.
  // Without it no entry is held for its approval.
  planApproval?: PlanApprovalCheck;
  // Called after every change of the queue and its pass (sf serve: the plan revision); never throws.
  onQueueChanged?: () => void;
  // Called after a ticket was added (the dashboard, the CLI and MCP alike; sf serve: the automatic
  // check of a ticket without one); never throws.
  onAdded?: (workspace: string, ticket: string) => void;
  // Called in a pass for a queued ticket whose Task file has no check of its current version and
  // that nothing else holds (sf serve: the automatic check of a ticket without one); never throws.
  // Without it a pass asks for nothing and looks at no plan again.
  onUnchecked?: (workspace: string, ticket: string) => void;
  // The updating marker: while it is true a pass starts no queued ticket and calls no
  // limitReset; the reset timer is armed again as always, so a parked job stays in waiting_limit.
  // Checked at the start of a pass and again right before each start and each limitReset.
  updating?: () => boolean;
  // The tickets' history, where addByItself records queued_by_itself; none records nothing.
  history?: Pick<TicketHistory, 'append'>;
  // The machine's resources, sampled right before each queued start (sf serve only); none: no gate.
  resourceCheck?: QueueResourceCheck;
}

type QueueExecution = Pick<Execution, 'start' | 'fetchBase' | 'limitReset'>;
type QueueSetup = Pick<Setup, 'dependencyStates' | 'lastJobBase'>;
type QueueJobs = Pick<JobStore, 'list' | 'read'>;

// What a pass knows of a queued ticket's Task file: the tickets it lands after, the one it builds
// on (null without builds_on) and the branch its start fetches (continues, else base; '' when
// unknown), or gone (no Task file, or its workspace is not registered any more: the entry is
// dropped). A Task file that cannot be read otherwise waits for nothing: its start says why it
// cannot start.
type TaskInfo = { refs: TicketRef[]; buildsOn: TicketRef | null; base: string } | 'gone';

// The scheduler and the changes of the queue (see the top of this file).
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
  // The user's removals, beside queue.json.
  readonly #removed: RemovedStore;
  readonly #gate: QueueResourceGate;
  // Every pass and every change, one at a time.
  #chain: Promise<unknown> = Promise.resolve();
  // A pass is queued on the chain and has not begun: a new event needs no second one.
  #passQueued: Promise<void> | undefined;
  // The last work of each ticket under withTicket, by "<workspace>/<ticket>".
  readonly #ticketLocks = new Map<string, Promise<void>>();
  #timer: NodeJS.Timeout | undefined;
  // The reset timer: at the earliest reset of the parked jobs or the earliest next try of an entry
  // whose start could not fetch, whichever comes first.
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

  // Runs work after every pass and change asked for before it.
  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#chain.catch(() => undefined).then(work);
    this.#chain = next;
    return next;
  }

  // Asks for a pass (a job's state changed, the queue changed, the timer); one already waiting to
  // begin covers this one too. Resolves when that pass has ended; never rejects (a failed pass is
  // logged).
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

  // Runs work for a ticket after the work asked for it before: the scheduler's last look
  // at a ticket's plan and its start, and the factory's own writes of its Task file (write_task,
  // the dashboard's Save), so no such write lands between the look and the job's claim. Work for
  // other tickets runs meanwhile.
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

  // Settles once every pass and change asked for so far has ended (tests).
  async idle(): Promise<void> {
    let seen: Promise<unknown> | undefined;
    while (seen !== this.#chain) {
      seen = this.#chain;
      await seen.catch(() => undefined);
    }
  }

  // No pass runs after this (sf serve stops); the dependency, reset and resource timers go.
  close(): void {
    this.#closed = true;
    this.#gate.close();
    clearTimeout(this.#timer);
    this.#timer = undefined;
    clearTimeout(this.#resetTimer);
    this.#resetTimer = undefined;
  }

  // A change of the queue, then a pass (pass false: none) and onQueueChanged (it never throws: sf serve's wake of the plan revision); changeHold: a compare-and-change of the hold in one step (src/commands.ts queueHoldFree, src/auto-land-serve.ts releaseOldHold).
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

  // The plan revision's change of an entry (src/plan-revision.ts): work runs on the chain, then under the ticket's lock
  // (write_task's, Save's, the approvals'), with the entry (undefined: not queued) and save, which writes queue.json now.
  reviseEntry<T>(workspace: string, ticket: string, work: (entry: QueueEntry | undefined, save: () => Promise<void>) => Promise<T>): Promise<T> {
    checkRef(workspace, ticket);
    return this.#change((queue) => this.withTicket(workspace, ticket, () => work(queue.entries.find((other) => sameTicket(other, { workspace, ticket })), () => this.#store.write(queue))));
  }

  // What a queued ticket's revision waits for, as last known: its lands_after rows, and the ticket it
  // builds on while it can neither build on it (#canBuildOn) nor finds it merged (null otherwise).
  async revisionWaits(ref: TicketRef): Promise<{ landsAfter: DependencyRow[]; buildsOn: DependencyRow | null } | 'gone'> {
    const info = await this.#taskInfo(ref);
    if (info === 'gone') {
      return 'gone';
    }
    const open = info.buildsOn === null || (await this.#canBuildOn(info.buildsOn)) ? [] : (await this.#setup.dependencyStates([info.buildsOn], { fresh: false })).filter((row) => row.state !== 'merged');
    return { landsAfter: await this.#setup.dependencyStates(info.refs, { fresh: false }), buildsOn: open[0] ?? null };
  }

  // The merged check's lookup: the dependency states and the fetch of a base (the plan revision's landings too).
  get dependencyLookup(): DependencyLookup {
    return { setup: this.#setup, fetchBase: (workspace, base) => this.#execution.fetchBase(workspace, base) };
  }

  // Adds a planned ticket at position at (1-based; default and beyond the end: the end). Refused:
  // no Task file (task_not_found), a skeleton (task_draft), a ticket with a live job (job_exists),
  // a ticket already queued (already_queued). Clears the ticket's last start error.
  // A removal of the ticket the user recorded before goes: adding it by hand takes the "not now" back.
  async add(workspace: string, ticket: string, at?: number): Promise<{ position: number }> {
    checkRef(workspace, ticket);
    const index = at === undefined ? undefined : checkPosition(at, 'at');
    const result = await this.#change(async (queue) => {
      await this.#admit(queue, workspace, ticket);
      await this.#removed.forget({ workspace, ticket });
      return { position: insert(queue, { workspace, ticket }, index ?? queue.entries.length) };
    });
    this.#tell(this.#onAdded, workspace, ticket);
    return result;
  }

  // In a workspace with auto_queue, a ticket whose plan is ready joins the queue by itself:
  // checkSha256, the check sha256 of the Task file the ready check read (none: a Task that needs no check, as write_task
  // found it); gate: the plan check gate, read in the look (none: on). Left out with the reason (ByItself), never thrown.
  // The look, the entry's write and its history entry hold the queue's chain, then the ticket's lock:
  // a write_task or a Save lands before the look (task_changed) or after them all, where the
  // scheduler's plan check holds the new version. So the version queued is the one found ready.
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
      // Still under the lock: a write_task or a Save after it is recorded after it, as the newest version.
      await this.#history?.append(workspace, ticket, { kind: 'queued_by_itself', by: 'factory', sha256: looked.textSha256 }).catch((error: unknown) => console.error(error));
      return { queued: true, position };
    }));
    if (result.queued) {
      this.#tell(this.#onAdded, workspace, ticket);
      // No caller refreshes the pages after it (add's callers do): the change feed hears of it here.
      this.#onChange();
    }
    return result;
  }

  // The refusals add and addByItself share: a ticket already queued (already_queued), no Task file
  // (task_not_found), a skeleton (task_draft), a ticket with a live job (job_exists). Returns the
  // workspace and the Task file's text.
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

  // A callback of the options for a ticket (onAdded, onUnchecked); it never throws.
  #tell(callback: (workspace: string, ticket: string) => void, workspace: string, ticket: string): void {
    try {
      callback(workspace, ticket);
    } catch (error) {
      console.error(error);
    }
  }

  // Start anyway: the queued ticket starts whatever its plan check says, for any version
  // of its Task file, until it leaves the queue (not_queued otherwise). It skips only the check: where
  // the workspace requires plan approval, the saved Task file must be approved (planApproval:
  // plan_approval_required, nothing written), and an edited one is held again until approved. The
  // look and the write hold the queue's chain, then the ticket's lock, as an approval and a Save.
  async force(workspace: string, ticket: string): Promise<{ force: true }> {
    checkRef(workspace, ticket);
    return this.#change((queue) => this.withTicket(workspace, ticket, async () => {
      const index = queuedIndex(queue, workspace, ticket);
      await this.#planApproval?.(workspace, ticket);
      queue.entries[index]!.force = true;
      return { force: true as const };
    }));
  }

  // Takes a queued ticket out (not_queued otherwise): the user's "not now". The removal is recorded
  // with the sha256 of the Task file's text (none when it cannot be read), so addByItself leaves the
  // ticket out until its Task file changes. The read of the text and the record hold the queue's chain,
  // then the ticket's lock (as addByItself): a write_task or a Save lands before them, or after them
  // as a changed text.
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

  // Moves a queued ticket to position to (1-based; beyond the end: the end).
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

  // The number of jobs that may run at once, 1-20 (invalid_limit). Lowering it stops no job.
  async limit(maxRunning: number): Promise<{ max_running: number }> {
    if (!Number.isInteger(maxRunning) || maxRunning < MIN_RUNNING || maxRunning > MAX_RUNNING) {
      throw new FactoryError('invalid_limit', `The limit must be a whole number from ${MIN_RUNNING} to ${MAX_RUNNING}.`);
    }
    return this.#change((queue) => {
      queue.max_running = maxRunning;
      return { max_running: maxRunning };
    });
  }

  // Held: the scheduler starts nothing until release; the reason is shown (none: null).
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

  // The rule at a usage limit's reset: resume-then-queue, resume-only or wait (invalid_rule).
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

  // The scheduler starts again; the reason goes. The limit hold stays while a job is parked.
  release(): Promise<{ held: false }> {
    return this.#change((queue) => {
      queue.held = false;
      queue.hold_reason = null;
      return { held: false as const };
    });
  }

  // The queue as it is now: its limit, the running count, the entries with what each waits for (their dependency states as
  // last known: the merged check's cache applies) and the next one to start; the entries looked at side by side through reads (src/queue-reads.ts: the tickets payload's, else its own).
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
    // A breach shows only while it is what holds next back.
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

  // What a queued ticket waits for, as last known (the merged check's cache applies): the tickets
  // it lands after that are not merged, then the ticket it builds on unless it can build on it
  // (#canBuildOn) or it is merged, unless already listed.
  async #waits(info: Exclude<TaskInfo, 'gone'>, reads?: QueueReads): Promise<DependencyRow[]> {
    const waits = (await this.#setup.dependencyStates(info.refs, { fresh: false }, reads)).filter((row) => row.state !== 'merged');
    const ref = info.buildsOn;
    if (ref === null || (await this.#canBuildOn(ref, reads)) || waits.some((row) => sameTicket(row, ref))) {
      return waits;
    }
    return [...waits, ...(await this.#setup.dependencyStates([ref], { fresh: false }, reads)).filter((row) => row.state !== 'merged')];
  }

  // Whether the job of the ticket a queued ticket builds on has a prepared commit to build on.
  async #canBuildOn(ref: TicketRef, reads?: QueueReads): Promise<boolean> {
    return buildsOnCommit(await jobOf(this.#jobs, ref.workspace, ref.ticket, reads).catch(() => undefined)) !== null;
  }

  // Whether the tickets a queued ticket waits for are done: those it lands after merged, the one it
  // builds on merged or with a prepared commit to build on (dependenciesMerged fetches as it says).
  async #dependenciesDone(info: Exclude<TaskInfo, 'gone'>, fetched: Map<string, boolean>): Promise<boolean> {
    const lookup = this.dependencyLookup;
    return (await dependenciesMerged(lookup, info.refs, fetched)) && (info.buildsOn === null || (await this.#canBuildOn(info.buildsOn)) || (await dependenciesMerged(lookup, [info.buildsOn], fetched)));
  }

  // One pass: first the parked jobs whose usage limit reset (#resets) and the reset timer;
  // then, unless held by hand or by a parked job, the entries whose Task file is gone or whose ticket
  // has a live job leave the queue (and so do the start errors of those tickets); then, while fewer
  // jobs run than max_running, the first entry whose plan does not hold it (ready or forced)
  // and whose dependencies are all merged (the ticket it builds on merged, or with a prepared commit
  // to build on) leaves queue.json and starts. An entry held by its plan
  // stays in place; the end of a Task check asks for a pass. An entry whose next try is ahead
  // (retry_at) is passed over; a start that fails with RETRY_CODE puts its entry back in its place
  // with the next try, and the reset timer is armed again for it. Last, unless the factory is being
  // updated, each entry that nothing else holds and whose plan has no check gets it asked for
  // (onUnchecked), whatever the free slots. The resource gate samples the machine right before each
  // start; a breach ends the starts of the pass and asks for no check. Returns whether it changed
  // the queue or started a job.
  async #pass(): Promise<boolean> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#closed) {
      return false;
    }
    let changed = await this.#resets();
    const queue = await this.#store.read();
    const jobs = await this.#jobs.list();
    // While the factory is being updated nothing starts; the catch-up asks for a pass.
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
    // "<workspace> <base>" fetched in this pass (once each), and whether the fetch succeeded.
    const fetched = new Map<string, boolean>();
    let waiting = false;
    // The entries whose plan held them at the last look, under the ticket's lock: not tried again
    // in this pass.
    const heldNow = new Set<QueueEntry>();
    // A start in this pass could not fetch: the timer is armed again for its next try.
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
      // The last look at the plan and the start under the ticket's lock (withTicket): a write_task
      // or a Save of the Task file lands before the look, which sees it, or after the job's claim,
      // which refuses it (job_active). So the version started is the one found ready.
      const outcome = await this.withTicket(entry.workspace, entry.ticket, async (): Promise<'held' | 'limit' | 'next' | 'updating' | 'blocked' | 'stopped'> => {
        // The merged check may have fetched for seconds: the marker is looked at again.
        if (this.#updating()) {
          return 'updating';
        }
        if (!(await startHold(this.#planApproval, this.#planCheck, entry)).eligible) {
          return 'held';
        }
        // The machine, last: a breach, a close or the marker during the sample claims nothing.
        const gate = await this.#gate.check(entry);
        if (gate !== 'allow') {
          return gate;
        }
        const index = queue.entries.indexOf(entry);
        queue.entries.splice(index, 1);
        // The start's time, for the health check queue, in the same write; the one before, for a start refused for its approval.
        const lastStart = queue.last_start;
        queue.last_start = now();
        // Out of queue.json before the start: a restart in between never starts it twice.
        await this.#store.write(queue);
        changed = true;
        try {
          await this.#execution.start(entry.workspace, entry.ticket, { queued: true });
        } catch (error) {
          if (error instanceof FactoryError && error.code === 'job_limit') {
            // A start by hand took the slot: the entry goes back where it was; the next pass goes on.
            queue.entries.splice(index, 0, entry);
            await this.#store.write(queue);
            return 'limit';
          }
          if (error instanceof FactoryError && error.code === 'job_exists') {
            // Started by hand since the pass read the jobs: out of the queue without an error.
            return 'next';
          }
          if (error instanceof FactoryError && error.code === PLAN_APPROVAL_REQUIRED) {
            // The Task file changed since the look, unapproved: the entry goes back as it was, with the last start
            // as it was (absent too), without an error, held for this pass.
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
            // The base could not be fetched (the start left no job): the entry goes back where it
            // was, with its next try; the user is told at the first failure only.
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
    // An entry whose plan has no check of its current Task file and that nothing else holds gets its
    // check asked for, whatever the free slots, unless a busy machine stopped the starts.
    const onUnchecked = this.#onUnchecked;
    if (onUnchecked !== undefined && !blocked && !this.#closed && !this.#updating()) {
      for (const entry of queue.entries) {
        const info = infos.get(`${entry.workspace}/${entry.ticket}`);
        if (info !== undefined && info !== 'gone' && !retryPending(entry, this.#clock()) && (await planHold(this.#planCheck, entry)).reason === PLAN_NOT_CHECKED && (await this.#dependenciesDone(info, fetched))) {
          this.#tell(onUnchecked, entry.workspace, entry.ticket);
        }
      }
    }
    // A slot is free and an entry waits for a dependency: look again later for a merge on the host.
    if (waiting && running < queue.max_running && !this.#closed) {
      this.#timer = setTimeout(() => void this.schedule(), this.#recheckMs);
      this.#timer.unref();
    }
    if (retried) {
      await this.#armResetTimer();
    }
    return changed;
  }

  // The parked jobs whose reset has passed, in park order, under queue.json's rule: resumed
  // (resume-then-queue, resume-only) or marked to wait for the user (wait); after resume-only and
  // wait the queue is held by hand. One notification for them all. Then the reset timer is armed at
  // the earliest reset still ahead. Returns whether anything changed.
  async #resets(): Promise<boolean> {
    clearTimeout(this.#resetTimer);
    this.#resetTimer = undefined;
    const rule = (await this.#store.read()).on_limit;
    const due = timedJobs(await this.#jobs.list()).filter((job) => Date.parse(job.limit!.resets_at) <= this.#clock());
    let resumed = 0;
    let waiting = 0;
    for (const job of due) {
      // Under the updating marker no reset is applied; the timer below is armed again.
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
    // A hold by hand already in place keeps its own reason.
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

  // Arms the reset timer at the earliest reset still ahead of the parked jobs or the earliest
  // retry_at still ahead of the queue's entries, whichever comes first; none without either.
  // A retry_at that passed needs no timer: the entry starts at the next pass with a free slot.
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
      // A job still due was not handled (its step failed inside the factory): tried again a minute
      // later, not at once.
      waits.push(reset <= nowMs ? LIMIT_RECHECK_MS : reset - nowMs);
    }
    if (retry !== undefined) {
      waits.push(retry - nowMs);
    }
    if (waits.length === 0 || this.#closed) {
      return;
    }
    // setTimeout's bound is about 24.8 days; a later reset is looked at again then.
    this.#resetTimer = setTimeout(() => void this.schedule(), Math.min(...waits, 2 ** 31 - 1));
    this.#resetTimer.unref();
  }
}
