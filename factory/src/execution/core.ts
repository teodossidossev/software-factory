// Shared state, locks and state transitions for the job lifecycle.
// The operation lock is local to this process. Git locks span processes.
import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import { withoutImageData } from '../attachments.js';
import type { Config } from '../config.js';
import { type DecisionNote, DecisionRecorder } from '../decision-records.js';
import { observeSettings } from '../decision-settings.js';
import { FactoryError } from '../errors.js';
import { GATE_REVIEWER } from '../gate.js';
import { checkTransition, cutEvent, type Job, type JobAction, type JobState, JobStore, laterThan, now, RESUMABLE_STATES, TERMINAL_STATES } from '../jobs.js';
import { releaseAllAgentScratch } from '../agent-scratch.js';
import type { Workspace } from '../registry.js';
import { REVIEWER } from '../review.js';
import { withLock } from '../pid-lock.js';
import { Runners } from '../runner.js';
import { TICKET_DESCRIPTION, TICKET_PATTERN } from '../task-file.js';
import type { Retired, StateListener } from './dto.js';
import type { JobScope, JobStorePort, LivePort, LockPort, NoticePort, RunnerPort, SettingsPort, StopPort } from './ports.js';
import type { ExecutionOptions, Live, RunningReview } from './shared.js';
import { continuationScope } from './workflow-dispatch.js';
import { refusePendingDecision } from './workflow-decisions.js';
import { applyContinuation, settleContinuation, unreconciled } from './workflow-continuations.js';
import { WorkflowSteps } from './workflow-dispatch-steps.js';
import { keepsSession } from './workflow-landing-recovery.js';
import { effectId } from '../workflow-continuation-journal.js';
import { applyJobWrite, jobDiff, journaledEvent, type JobWriteInput, type JournalScope, journalOf, nextOrdinal, planEvent, recordEffect, savedEffect, withJournal } from './continuation-journal.js';
import type { EventRecord } from '../job-events.js';

const stateEvent = (input: JobWriteInput): EventRecord => {
  const t = input.transition!;
  return { ts: t.updated_at, iteration: t.iteration, state: { from: t.from, to: t.to, ...(t.error !== null ? { error: t.error } : {}) } };
};

export type ClearAfter = (workspace: string, except: string | undefined, log: { job: Job; iteration: number }) => Promise<void>;

export class Core implements JobStorePort, LockPort, LivePort, RunnerPort, NoticePort, SettingsPort, StopPort {
  readonly jobs: JobStore;
  readonly decisions: DecisionRecorder;
  readonly config: Config;
  readonly resolve: (name: string) => Promise<Workspace>;
  readonly #onStateChange: StateListener;
  readonly handbook: string;
  readonly live = new Map<string, Live>();
  readonly reviews = new Map<string, RunningReview>();
  #held = false;
  readonly #waiting: Array<() => void> = [];
  readonly #holder = new AsyncLocalStorage<object>();
  #turn: object | undefined;
  #pending = 0;
  readonly #gitLocks = new Map<string, Promise<unknown>>();
  // Undefined in sf serve.
  readonly #runner: { workspace: string; ticket: string } | undefined;
  readonly runners: Runners | undefined;
  // Sandbox config lock checks scan the real /proc when this path is undefined.
  readonly lockProc: string | undefined;
  // The run queue falls back to config.maxJobs when this getter is undefined.
  readonly maxRunning: (() => Promise<number>) | undefined;
  // Undefined when Setup is unavailable.
  readonly archiveTicket: ((workspace: string, ticket: string, landingId?: string) => Promise<Retired | undefined>) | undefined;
  readonly steps: WorkflowSteps;
  #stopping = false;
  readonly #pendingContinuations = new Map<string, { key: string; createdAt: string; applied: boolean }>();
  #clearAfter: ClearAfter | undefined;

  constructor(config: Config, resolve: (name: string) => Promise<Workspace>, onStateChange: StateListener, handbook: string, options: ExecutionOptions) {
    this.config = config;
    this.jobs = new JobStore(config.stateDir);
    this.decisions = new DecisionRecorder({
      jobs: this.jobs, lockDir: join(config.stateDir, 'locks', 'decisions'),
      // Record the settings the operation used, including those frozen in a live session.
      observe: (job, ticket, used) => observeSettings(config, async () => used ?? this.live.get(`${job.workspace}/${job.ticket}`)?.workspace ?? resolve(job.workspace), this.jobs, job, ticket),
    });
    this.resolve = resolve;
    this.#onStateChange = onStateChange;
    this.handbook = handbook;
    this.#runner = options.runner;
    this.runners = options.runner === undefined ? new Runners(this.jobs, options.launch) : undefined;
    this.lockProc = options.lockProc;
    this.maxRunning = options.maxRunning;
    this.archiveTicket = options.archiveTicket;
    this.jobs.setBeforeChange((workspace, ticket) => this.applyInFlight({ workspace, ticket }));
    this.steps = new WorkflowSteps({ store: this, locks: this, settings: this });
  }

  // Drop a continuation if its decision never applies. Otherwise keep its guards until settled.
  // If work fails after applying it, keep it open so recovery can finish missing effects.
  async continueOnFirstChange<T>(job: Job, key: string, work: () => Promise<T>): Promise<T> {
    const id = `${job.workspace}/${job.ticket}`;
    const pending = { key, createdAt: job.created_at, applied: false };
    this.#pendingContinuations.set(id, pending);
    const ports = { store: this, locks: this, settings: this };
    try {
      const result = await continuationScope.run(key, () => withJournal(this.jobs, this.config.stateDir, job, key, work, () => this.applyInFlight(job)));
      await settleContinuation(ports, job, key, true);
      return result;
    } catch (error) {
      // Preserve the work's error even if settling the continuation fails too.
      await settleContinuation(ports, job, key, false).catch((failure: unknown) => console.error(failure));
      throw error;
    } finally {
      if (this.#pendingContinuations.get(id) === pending) {
        this.#pendingContinuations.delete(id);
      }
    }
  }

  isStopping(): boolean {
    return this.#stopping;
  }

  setStopping(): void {
    this.#stopping = true;
  }

  bindClearAfter(clearAfter: ClearAfter): void {
    this.#clearAfter = clearAfter;
  }

  get pending(): number {
    return this.#pending;
  }

  locked<T>(work: () => Promise<T>): Promise<T> {
    this.#pending += 1;
    const next = (async () => {
      const turn = await this.#acquire({});
      try {
        return await this.#holder.run(turn, work);
      } finally {
        this.#release();
      }
    })();
    const settled = (): void => {
      this.#pending -= 1;
    };
    next.then(settled, settled);
    return next;
  }

  // The holder gives up its turn and rejoins the back of the queue even if work throws.
  async unlocked<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.#holder.getStore();
    if (turn === undefined || turn !== this.#turn) {
      return work();
    }
    this.#release();
    try {
      return await this.#holder.exit(work);
    } finally {
      await this.#acquire(turn);
    }
  }

  async #acquire(turn: object): Promise<object> {
    if (this.#held) {
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    }
    this.#held = true;
    this.#turn = turn;
    return turn;
  }

  #release(): void {
    this.#turn = undefined;
    const next = this.#waiting.shift();
    if (next === undefined) {
      this.#held = false;
    } else {
      next();
    }
  }

  // Refuse mutations with a pending decision while holding the same lock used for the mutation.
  lockedJob<T>(scope: JobScope, work: (reconciling: boolean) => Promise<T>, queued = false): Promise<T> {
    return this.locked(async () => work(await this.#refusePending(scope, queued)));
  }

  inFlight(scope: JobScope): string | undefined {
    return this.#pendingContinuations.get(`${scope.workspace}/${scope.ticket}`)?.key;
  }

  // Apply the continuation before its first job file write or workflow gate, whichever comes first.
  // Appending a log event alone skips JobStore's beforeChange hook.
  async applyInFlight(scope: JobScope): Promise<void> {
    const continuation = this.#pendingContinuations.get(`${scope.workspace}/${scope.ticket}`);
    if (continuation !== undefined && !continuation.applied) {
      continuation.applied = true;
      const job = await this.jobs.read(scope.workspace, scope.ticket);
      if (job !== undefined && job.created_at === continuation.createdAt) {
        await applyContinuation({ store: this, locks: this, settings: this }, job, continuation.key);
      }
    }
  }

  // An open continuation blocks new mutations while the runner reconciles it.
  // Its own handler can proceed. New requests may queue for the runner to check after recovery.
  async #refusePending(scope: JobScope, queued: boolean): Promise<boolean> {
    const job = await this.jobs.read(scope.workspace, scope.ticket);
    if (job === undefined) {
      return false;
    }
    const ports = { store: this, locks: this, settings: this };
    const continuing = this.#pendingContinuations.get(`${scope.workspace}/${scope.ticket}`)?.createdAt === job.created_at;
    // Start the runner only if the read proves an open continuation. The guard checks read errors.
    const open = !continuing && this.runners !== undefined && (await unreconciled(ports, job).catch(() => [] as string[])).length > 0;
    if (open) {
      await this.runners!.ensure(scope.workspace, scope.ticket);
    }
    await refusePendingDecision(ports, job, continuing || (open && queued), scope.intent);
    return open && queued;
  }

  gitLocked<T>(workspace: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#gitLocks.get(workspace) ?? Promise.resolve();
    const path = join(this.config.stateDir, 'locks', `git-${workspace}.lock`);
    const next = previous.catch(() => undefined).then(() => withLock(path, work));
    this.#gitLocks.set(workspace, next);
    return next;
  }

  // The decision record observes the transition and cannot decide its outcome.
  // Pass `at` when the caller has already recorded the transition time.
  async transition(job: Job, to: JobState, action: JobAction, error?: { code: string; message: string }, lines?: string[], note?: DecisionNote, at?: string): Promise<Job> {
    const journal = journalOf(job);
    if (journal !== undefined) {
      return this.#journaledTransition(journal, job, to, action, error, lines, note, at);
    }
    const from = job.state;
    const next = this.#nextJob(job, to, action, error, at);
    await this.decisions.record(next, from, job.iteration, action, note, async () => {
      await this.jobs.write(next);
      await this.jobs.appendEvent(job.workspace, job.ticket, {
        ts: next.updated_at,
        iteration: job.iteration,
        state: { from, to, ...(error !== undefined ? { error } : {}) },
      });
    });
    try {
      this.#onStateChange(next, from, lines);
    } catch (listenerError) {
      console.error(listenerError);
    }
    // Keep scratch for pushes where landing recovery may resume the Implementer session.
    if (TERMINAL_STATES.includes(to) && next.engine === 'workflow' && !(await keepsSession(this.resolve, next, from, action))) {
      await releaseAllAgentScratch(this.jobs.dir(next.workspace, next.ticket))
        .catch((scratchError: unknown) => console.error(`${next.workspace}/${next.ticket}: the agents' scratch could not be released: ${scratchError instanceof Error ? scratchError.message : String(scratchError)}`));
    }
    return next;
  }

  // Keep the hand-over record if recovery needs to repair an interrupted step.
  #nextJob(job: Job, to: JobState, action: JobAction, error: { code: string; message: string } | undefined, at = laterThan(job.updated_at, now())): Job {
    checkTransition(job.state, to, action);
    const { error: _previous, paused, limit, handoff_skipped: skipped, handover, continuation_write: _write, ...rest } = job;
    // Publish the gate's decision in the same write as the state it chose.
    const mark = this.steps.takeMark(job);
    return {
      ...rest, state: to, updated_at: at, ...(error !== undefined ? { error } : {}), ...(mark !== undefined ? { workflow_decision: mark } : {}),
      ...(RESUMABLE_STATES.includes(to) && paused !== undefined ? { paused } : {}),
      ...(to === 'waiting_limit' && limit !== undefined ? { limit } : {}),
      ...(to === 'ready_for_human_review' && skipped !== undefined ? { handoff_skipped: skipped } : {}),
      ...(handover !== undefined && (to === 'handed_over' || handover.step !== null) ? { handover } : {}),
    };
  }

  // Tag job.json with continuation_write so replay can prove the saved write already happened.
  // Replay can then append a missing state event without recording the decision again.
  async #journaledTransition(journal: JournalScope, job: Job, to: JobState, action: JobAction, error: { code: string; message: string } | undefined, lines: string[] | undefined, note: DecisionNote | undefined, at: string | undefined): Promise<Job> {
    const n = nextOrdinal(journal, to);
    const selector = `transition/${to}/${n}`;
    const tag = { continuation: journal.key, effect: effectId('job_write', selector) };
    const saved = await savedEffect<JobWriteInput>(journal, 'job_write', selector);
    const current = (await this.jobs.read(job.workspace, job.ticket)) ?? job;
    let input = saved?.input;
    let next: Job;
    const proved = current.continuation_write?.continuation === tag.continuation && current.continuation_write.effect === tag.effect;
    if (saved?.entry.done === true || (saved !== undefined && proved)) {
      next = current;
    } else {
      // A saved write without proof must be applied from the journal's fields.
      if (input === undefined) {
        const built = this.#nextJob(job, to, action, error, at);
        // Diff against the current job.json, including the handler's other writes.
        // Apply the saved fields because the journal redacts them before it stores them.
        input = await recordEffect(journal, 'job_write', selector, { ...jobDiff(current, built), transition: { action, from: job.state, to, error: error ?? null, iteration: job.iteration, updated_at: built.updated_at } });
      }
      // Journal the event before writing job.json so recovery can append it after a crash.
      await planEvent(job, `state/${to}/${n}`, () => stateEvent(input!));
      next = applyJobWrite(current, input, tag);
      await this.decisions.record(next, input.transition!.from, input.transition!.iteration, action, note, () => this.jobs.write(next));
      journal.published = true;
    }
    if (saved?.entry.done !== true) {
      await journal.store.markContinuationEffect(journal.key, 'job_write', selector);
    }
    const t = input!.transition!;
    await journaledEvent(this.jobs, job, `state/${to}/${n}`, () => stateEvent(input!));
    try {
      this.#onStateChange(next, t.from, lines);
    } catch (listenerError) {
      console.error(listenerError);
    }
    return next;
  }

  async job(workspace: string, ticket: string): Promise<Job> {
    if (!TICKET_PATTERN.test(ticket)) {
      throw new FactoryError('invalid_ticket', `ticket must be ${TICKET_DESCRIPTION}.`);
    }
    const job = await this.jobs.read(workspace, ticket);
    if (job === undefined) {
      throw new FactoryError('job_not_found', `There is no job for ${workspace}/${ticket}.`);
    }
    return job;
  }

  serveRunners(): Runners {
    if (this.runners === undefined) {
      throw new Error('Only sf serve starts and stops runners.');
    }
    return this.runners;
  }

  runnerJob(): { workspace: string; ticket: string } {
    if (this.#runner === undefined) {
      throw new Error("Turns and reviews run in the job's runner, not in sf serve.");
    }
    return this.#runner;
  }

  // The caller must redact event text before passing it in for logging.
  appendLive(job: Job, type: 'review_message' | 'gate_event', raw: unknown, reviewer: string = REVIEWER): Promise<void> {
    const { value, truncated } = cutEvent(withoutImageData(raw));
    const cut = truncated ? { truncated: true as const } : {};
    return this.jobs.appendEvent(job.workspace, job.ticket, type === 'review_message'
      ? { ts: now(), iteration: job.iteration, type, reviewer, message: value, ...cut }
      : { ts: now(), iteration: job.iteration, type, reviewer: GATE_REVIEWER, event: value, ...cut });
  }

  // Bind the hand-over cleanup first. It logs failures and leaves locks other jobs may be using.
  afterSession(job: Job, iteration = job.iteration): Promise<void> {
    if (this.#clearAfter === undefined) {
      throw new Error('Core.afterSession before src/execution.ts bound the hand-over part.');
    }
    return this.#clearAfter(job.workspace, job.ticket, { job, iteration });
  }

  // Report an MR change to listeners as a notification with the same source and destination state.
  announce(job: Job, lines: string[]): void {
    try {
      this.#onStateChange(job, job.state, lines);
    } catch (listenerError) {
      console.error(listenerError);
    }
  }
}
