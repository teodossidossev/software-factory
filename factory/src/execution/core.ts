// The shared state and seams of the job lifecycle's parts: the job store, the config, the
// live Implementer sessions and the running reviews of this process, the operation lock (locked),
// the per-workspace Git lock (gitLocked), transition (every state change after the first, the seam
// for notifications and for JOB_TRANSITIONS in src/jobs.ts), and the runner seams. No job
// logic: the parts hold it. Core implements the narrow ports of ./ports.ts; each part takes
// only the ports it uses, and src/execution.ts wires the parts to each other.
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { SNAPSHOT_FILE } from '../workflow-snapshot.js';
import { withoutImageData } from '../attachments.js';
import { recordClassicProof } from '../classic-proof.js';
import type { Config } from '../config.js';
import { type DecisionNote, DecisionRecorder } from '../decision-records.js';
import { observeSettings } from '../decision-settings.js';
import { FactoryError } from '../errors.js';
import { GATE_REVIEWER } from '../gate.js';
import { checkTransition, cutEvent, type Job, type JobAction, type JobState, JobStore, now, RESUMABLE_STATES, TERMINAL_STATES } from '../jobs.js';
import { releaseAllAgentScratch } from '../agent-scratch.js';
import type { Workspace } from '../registry.js';
import { REVIEWER } from '../review.js';
import { withLock } from '../pid-lock.js';
import { Runners } from '../runner.js';
import { TICKET_DESCRIPTION, TICKET_PATTERN } from '../task-file.js';
import type { Retired, StateListener } from './dto.js';
import type { JobScope, JobStorePort, LivePort, LockPort, NoticePort, RunnerPort, SettingsPort, StopPort } from './ports.js';
import type { ExecutionOptions, Live, RunningReview } from './shared.js';
import type { Superseded } from '../workflow-checkpoint-schema.js';
import { continuationScope, type EngineSelector, jobEngine } from './workflow-dispatch.js';
import { pinClassic } from './workflow-dispatch-recovery.js';
import { pinningExplicitly } from './workflow-pin.js';
import { refusePendingDecision } from './workflow-decisions.js';
import { applyContinuation, settleContinuation, unreconciled } from './workflow-dispatch-adapters.js';
import { WorkflowSteps } from './workflow-dispatch-steps.js';
import { keepsSession } from './workflow-landing-recovery.js';
import { effectId } from '../workflow-continuation-journal.js';
import { applyJobWrite, jobDiff, journaledEvent, type JobWriteInput, type JournalScope, journalOf, nextOrdinal, planEvent, recordEffect, savedEffect, withJournal } from './continuation-journal.js';
import type { EventRecord } from '../job-events.js';

// The state event of a journaled state change, from its saved write: its time, iteration, source,
// destination and error.
const stateEvent = (input: JobWriteInput): EventRecord => {
  const t = input.transition!;
  return { ts: t.updated_at, iteration: t.iteration, state: { from: t.from, to: t.to, ...(t.error !== null ? { error: t.error } : {}) } };
};

// The hand-over part's check of the sandbox's leftover config lock after a session (clearAfter).
export type ClearAfter = (workspace: string, except: string | undefined, log: { job: Job; iteration: number }) => Promise<void>;

export class Core implements JobStorePort, LockPort, LivePort, RunnerPort, NoticePort, SettingsPort, StopPort {
  readonly jobs: JobStore;
  readonly decisions: DecisionRecorder;
  readonly config: Config;
  readonly resolve: (name: string) => Promise<Workspace>;
  readonly #onStateChange: StateListener;
  readonly handbook: string;
  readonly live = new Map<string, Live>();
  // The running review of each job, by "<workspace>/<ticket>".
  readonly reviews = new Map<string, RunningReview>();
  // The operation lock: held or not, the turns waiting for it in order, and the holder's turn, which
  // its async context carries (#holder) so unlocked can give the lock up for a while.
  #held = false;
  readonly #waiting: Array<() => void> = [];
  readonly #holder = new AsyncLocalStorage<object>();
  #turn: object | undefined;
  // The operations under locked not settled yet.
  #pending = 0;
  // One Git lock per workspace for the operations on the shared checkout; a lock file under the
  // state directory serializes them with the other processes' (sf serve and the runners).
  readonly #gitLocks = new Map<string, Promise<unknown>>();
  // Runner mode: the job; sf serve: the runners it talks to.
  readonly #runner: { workspace: string; ticket: string } | undefined;
  readonly runners: Runners | undefined;
  // The /proc the sandbox's config lock check scans (ExecutionOptions.lockProc); undefined: the real one.
  readonly lockProc: string | undefined;
  // The run queue's limit max_running (ExecutionOptions.maxRunning); undefined: config.maxJobs.
  readonly maxRunning: (() => Promise<number>) | undefined;
  // Setup's ticket archive (ExecutionOptions.archiveTicket), the automatic landing's id forwarded; undefined: none.
  readonly archiveTicket: ((workspace: string, ticket: string, landingId?: string) => Promise<Retired | undefined>) | undefined;
  // The engine each job runs on (ExecutionOptions.engine, else jobEngine: classic).
  readonly engine: EngineSelector;
  // The workflow's gates at the classic boundaries (execution/workflow-dispatch-steps.ts).
  readonly steps: WorkflowSteps;
  // Runner mode: stop() was called; nothing new starts.
  #stopping = false;
  // The pins to classic waiting for a job's first change (pinOnFirstChange), by "<workspace>/<ticket>".
  readonly #pendingPins = new Map<string, { kind: Superseded; createdAt: string }>();
  // The stock continuations waiting for their classic handler's first change (continueOnFirstChange).
  readonly #pendingContinuations = new Map<string, { key: string; createdAt: string; applied: boolean }>();
  // The hand-over part's clearAfter, set by src/execution.ts once it has built the part (the
  // Core↔handover pair); afterSession throws before.
  #clearAfter: ClearAfter | undefined;

  constructor(config: Config, resolve: (name: string) => Promise<Workspace>, onStateChange: StateListener, handbook: string, options: ExecutionOptions) {
    this.config = config;
    this.jobs = new JobStore(config.stateDir);
    this.decisions = new DecisionRecorder({
      jobs: this.jobs, lockDir: join(config.stateDir, 'locks', 'decisions'),
      // The workspace as the classic step used it: the one its site gives, else the live session's
      // (frozen when it started) when the job has one, else the registry's entry now.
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
    // A legacy job (claimed before workflows were frozen: no workflow.snapshot.json) runs classic,
    // whatever the selector says.
    const select = options.engine;
    this.engine = select === undefined ? jobEngine : (job) => (select(job) === 'workflow' && existsSync(join(this.jobs.dir(job.workspace, job.ticket), SNAPSHOT_FILE)) ? 'workflow' : 'classic');
    this.jobs.setBeforeChange((workspace, ticket) => this.#applyPendingPin(workspace, ticket));
    this.steps = new WorkflowSteps({ store: this, locks: this, settings: this }, (job) => this.#pendingPins.get(`${job.workspace}/${job.ticket}`)?.createdAt === job.created_at);
  }

  // Runs work (a classic handler of a workflow job) with the run's pin to classic pending: recorded
  // (pinClassic) just before the first change work makes to the job's files, so a handler that
  // refuses before any change leaves the run on the workflow; dropped once work settles.
  async pinOnFirstChange<T>(job: Job, kind: Superseded, work: () => Promise<T>): Promise<T> {
    const key = `${job.workspace}/${job.ticket}`;
    const pending = { kind, createdAt: job.created_at };
    this.#pendingPins.set(key, pending);
    try {
      return await work();
    } finally {
      if (this.#pendingPins.get(key) === pending) {
        this.#pendingPins.delete(key);
      }
    }
  }

  // Runs work (the classic handler of a stock command edge) as the staged continuation's adapter: its
  // decision applied just before work's first change to the job's files (applyContinuation); once
  // work ends, carried out when it was applied, dropped when work refused before any change
  // (settleContinuation). The continuation's gate guards stay until then.
  async continueOnFirstChange<T>(job: Job, key: string, work: () => Promise<T>): Promise<T> {
    const id = `${job.workspace}/${job.ticket}`;
    const pending = { key, createdAt: job.created_at, applied: false };
    this.#pendingContinuations.set(id, pending);
    const ports = { store: this, locks: this, settings: this };
    try {
      // The handler's effects are recorded against the continuation (continuationScope), in its journal
      // when it has one (src/execution/continuation-journal.ts).
      const result = await continuationScope.run(key, () => withJournal(this.jobs, this.config.stateDir, job, key, work, () => this.applyInFlight(job)));
      await settleContinuation(ports, job, key, true);
      return result;
    } catch (error) {
      // The handler's own failure is the reply; a settlement that fails too is logged beside it.
      await settleContinuation(ports, job, key, false).catch((failure: unknown) => console.error(failure));
      throw error;
    } finally {
      if (this.#pendingContinuations.get(id) === pending) {
        this.#pendingContinuations.delete(id);
      }
    }
  }

  // The job's pending pin, recorded once before its first change (JobStore's beforeChange); only
  // for the run it was set for. A pending continuation is applied the same way. An explicit pin being
  // written for the job in this turn of the lock (workflow-pin.ts's pinGuardFix, the run still
  // unpinned when it began) takes the pending one's place: dropped, never recorded over it.
  async #applyPendingPin(workspace: string, ticket: string): Promise<void> {
    const key = `${workspace}/${ticket}`;
    await this.applyInFlight({ workspace, ticket });
    const pending = this.#pendingPins.get(key);
    if (pending === undefined) {
      return;
    }
    this.#pendingPins.delete(key);
    if (pinningExplicitly(workspace, ticket)) {
      return;
    }
    const job = await this.jobs.read(workspace, ticket);
    if (job !== undefined && job.created_at === pending.createdAt) {
      await pinClassic({ store: this, locks: this, settings: this }, job, pending.kind);
    }
  }

  isStopping(): boolean {
    return this.#stopping;
  }

  setStopping(): void {
    this.#stopping = true;
  }

  // src/execution.ts, once the hand-over part is built.
  bindClearAfter(clearAfter: ClearAfter): void {
    this.#clearAfter = clearAfter;
  }

  // The operations under locked not settled yet (Execution's idle).
  get pending(): number {
    return this.#pending;
  }

  // One state-changing operation at a time.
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

  // The lock given up while work runs (the operations waiting go first), then taken again at the end
  // of the queue, by the holder's own turn; outside a turn that holds it, work simply runs.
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

  // The lock taken for a turn, in order.
  async #acquire(turn: object): Promise<object> {
    if (this.#held) {
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    }
    this.#held = true;
    this.#turn = turn;
    return turn;
  }

  // The lock handed to the next turn waiting, or freed.
  #release(): void {
    this.#turn = undefined;
    const next = this.#waiting.shift();
    if (next === undefined) {
      this.#held = false;
    } else {
      next();
    }
  }

  // The job-scoped entry of the operation lock, for a mutation of that job (a command of the user,
  // the dashboard's or MCP's, a queued request where sf serve queues it and where the runner applies
  // it): in the same turn of the lock, before work's action checks, enqueue or effects, it is refused
  // while a workflow decision of the job's current run is pending (#refusePending). The answer, Abort
  // and Reset take locked instead. queued and work's reconciling: LockPort.lockedJob's.
  lockedJob<T>(scope: JobScope, work: (reconciling: boolean) => Promise<T>, queued = false): Promise<T> {
    return this.locked(async () => work(await this.#refusePending(scope, queued)));
  }

  // The stock continuation whose classic handler runs here for the job (continueOnFirstChange's).
  inFlight(scope: JobScope): string | undefined {
    return this.#pendingContinuations.get(`${scope.workspace}/${scope.ticket}`)?.key;
  }

  // That continuation applied now, once, for the run it was staged for: before its handler's first
  // change, to the job's files (JobStore's beforeChange) or the workflow's gate (a Retry's preparation
  // reaches the gate before it writes any of the job's files).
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

  // A pending workflow decision refuses the job's mutation (workflow-decisions.ts's
  // refusePendingDecision); a missing job is work's to refuse. A stock command's continuation not
  // reconciled yet never blocks its own pickup: in sf serve the job's runner is started, which
  // reconciles it first; a request queued for that runner goes (true: the runner checks it once it
  // reconciled), any other mutation is refused meanwhile. Its own handler goes on past it.
  async #refusePending(scope: JobScope, queued: boolean): Promise<boolean> {
    const job = await this.jobs.read(scope.workspace, scope.ticket);
    if (job === undefined) {
      return false;
    }
    const ports = { store: this, locks: this, settings: this };
    const continuing = this.#pendingContinuations.get(`${scope.workspace}/${scope.ticket}`)?.createdAt === job.created_at;
    // Recovery data that fails its checks proves no continuation: refusePendingDecision reports it.
    const open = !continuing && this.runners !== undefined && (await unreconciled(ports, job).catch(() => [] as string[])).length > 0;
    if (open) {
      await this.runners!.ensure(scope.workspace, scope.ticket);
    }
    await refusePendingDecision(ports, job, continuing || (open && queued), scope.intent);
    return open && queued;
  }

  // The checkout's Git operations of one workspace (fetch, worktree add and remove, branch
  // delete, the commit and rebase at Clean, push) never interleave; the rest runs concurrently.
  gitLocked<T>(workspace: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#gitLocks.get(workspace) ?? Promise.resolve();
    const path = join(this.config.stateDir, 'locks', `git-${workspace}.lock`);
    const next = previous.catch(() => undefined).then(() => withLock(path, work));
    this.#gitLocks.set(workspace, next);
    return next;
  }

  // Every state change after the first: refused (illegal_transition) before anything is written
  // unless JOB_TRANSITIONS allows it. action: the step that changes the state, a literal
  // at every call site. The state change's decision row (note: who decided, the result files) is
  // recorded around its write; a refused change has none, and the record never changes its outcome.
  // at: the change's time, when the site has recorded it already (ports.ts); else now.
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
    // A finished workflow run (completed, aborted, failed) releases its agents' scratch for good
    // (src/agent-scratch.ts); a release that fails is reported and leaves the folder in the job's.
    // One pushed that may land by itself keeps it: the landing's recovery may resume its Implementer
    // session (workflow-landing-recovery.ts keepsSession); its pin, Restart, Reset or archive releases it.
    if (TERMINAL_STATES.includes(to) && next.engine === 'workflow' && !(await keepsSession(this.resolve, next, from, action))) {
      await releaseAllAgentScratch(this.jobs.dir(next.workspace, next.ticket))
        .catch((scratchError: unknown) => console.error(`${next.workspace}/${next.ticket}: the agents' scratch could not be released: ${scratchError instanceof Error ? scratchError.message : String(scratchError)}`));
    }
    // A classic job ready for the user (src/classic-proof.ts): the classic engine's proof. A write
    // that fails is reported and leaves the job ready.
    if (action === 'ready' && (to === 'ready_for_human_review' || to === 'handed_over') && this.engine(next) === 'classic') {
      await recordClassicProof(this.config.stateDir, { completedAt: new Date(next.updated_at), source: 'job', job: `${next.workspace}/${next.ticket}` })
        .catch((proofError: unknown) => console.error(`${next.workspace}/${next.ticket}: the classic proof could not be recorded: ${proofError instanceof Error ? proofError.message : String(proofError)}`));
    }
    return next;
  }

  // The job after a state change, refused (illegal_transition) unless JOB_TRANSITIONS allows it.
  // What a pause interrupted is kept only while the job is paused or parked on a usage limit (with
  // the limit); why the hand-over did not happen only while ready_for_human_review, and the
  // hand-over only while handed_over, unless one of its steps was cut off (recover() repairs it).
  #nextJob(job: Job, to: JobState, action: JobAction, error: { code: string; message: string } | undefined, at = now()): Job {
    checkTransition(job.state, to, action);
    const { error: _previous, paused, limit, handoff_skipped: skipped, handover, continuation_write: _write, ...rest } = job;
    // The workflow decision this state change publishes (a gate's), written with it.
    const mark = this.steps.takeMark(job);
    return {
      ...rest, state: to, updated_at: at, ...(error !== undefined ? { error } : {}), ...(mark !== undefined ? { workflow_decision: mark } : {}),
      ...(RESUMABLE_STATES.includes(to) && paused !== undefined ? { paused } : {}),
      ...(to === 'waiting_limit' && limit !== undefined ? { limit } : {}),
      ...(to === 'ready_for_human_review' && skipped !== undefined ? { handoff_skipped: skipped } : {}),
      ...(handover !== undefined && (to === 'handed_over' || handover.step !== null) ? { handover } : {}),
    };
  }

  // A state change of a journaled continuation's handler (src/execution/continuation-journal.ts):
  // job_write transition/<to>/<n> and event state/<to>/<n>, n the change's ordinal to that state.
  // Made once: a replay finds job.json written (its continuation_write) and appends only a missing
  // state event, with its saved time, outside the decision record; a write recorded without its proof
  // is made again from its saved fields.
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
      if (input === undefined) {
        const built = this.#nextJob(job, to, action, error, at);
        // The fields against job.json as it is (the handler's own changes to the job included).
        // Saved redacted (a stop's message among them): the write applies the saved fields.
        input = await recordEffect(journal, 'job_write', selector, { ...jobDiff(current, built), transition: { action, from: job.state, to, error: error ?? null, iteration: job.iteration, updated_at: built.updated_at } });
      }
      // Its state event recorded (from the saved transition) before job.json moves, on a replay of a
      // recorded write too (a cut may have come before its event): a cut after the write leaves it to append.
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

  // sf serve's runners; runner mode has none and never reaches the calls that need them.
  serveRunners(): Runners {
    if (this.runners === undefined) {
      throw new Error('Only sf serve starts and stops runners.');
    }
    return this.runners;
  }

  // Runner mode's job; sf serve runs no turn and no review itself.
  runnerJob(): { workspace: string; ticket: string } {
    if (this.#runner === undefined) {
      throw new Error("Turns and reviews run in the job's runner, not in sf serve.");
    }
    return this.#runner;
  }

  // Appends one message of a running review (review_message) or one Codex event of a running gate
  // (gate_event), already redacted (src/redact.ts), to the job's events.jsonl, cut to its bound.
  // reviewer: whose session a review_message is (the simplification pass's too).
  appendLive(job: Job, type: 'review_message' | 'gate_event', raw: unknown, reviewer: string = REVIEWER): Promise<void> {
    const { value, truncated } = cutEvent(withoutImageData(raw));
    const cut = truncated ? { truncated: true as const } : {};
    return this.jobs.appendEvent(job.workspace, job.ticket, type === 'review_message'
      ? { ts: now(), iteration: job.iteration, type, reviewer, message: value, ...cut }
      : { ts: now(), iteration: job.iteration, type, reviewer: GATE_REVIEWER, event: value, ...cut });
  }

  // After a session of the job ended (an Implementer turn, the Claude review, the gate, the
  // simplification pass; iteration: the one it worked on): the sandbox's leftover config lock goes,
  // unless another job of the workspace runs. A failure is only logged; the job goes on.
  afterSession(job: Job, iteration = job.iteration): Promise<void> {
    if (this.#clearAfter === undefined) {
      throw new Error('Core.afterSession before src/execution.ts bound the hand-over part.');
    }
    return this.#clearAfter(job.workspace, job.ticket, { job, iteration });
  }

  // A change of the job's merge request outside a state change: the listeners (the notification,
  // the dashboard) hear of it as of a job that stays in its state.
  announce(job: Job, lines: string[]): void {
    try {
      this.#onStateChange(job, job.state, lines);
    } catch (listenerError) {
      console.error(listenerError);
    }
  }
}
