// The job lifecycle (a thin coordinator over its parts in src/execution/). Execution keeps the
// public operations that sf serve, the runner (sf run), the CLI and the tests call, each a call
// into the part that owns it. It builds one Core and wires the parts: each part takes only
// the ports of Core it uses, and the other parts it calls (the constructor below):
// - execution/core.ts: the shared state and seams (the job store, the config, the live sessions,
//   the running reviews, locked, gitLocked, transition: every state change after the first, the
//   seam for notifications and for JOB_TRANSITIONS in src/jobs.ts).
// - execution/ports.ts: the narrow ports Core implements, and which part uses which.
// - execution/start.ts: start, the worktree and the Task file's copy, restart, recover (the rule
//   for a restart of sf serve).
// - execution/turns.ts: the Implementer session, the end of a turn and the published iteration,
//   requestFix and the Fix section; execution/user-turns.ts the turns the user asks for (say, the
//   quick fix, the last review's comments).
// - execution/reviews.ts: the Claude review, the Codex gate, the ledger (settle), retryReview,
//   acceptGate, the simplification pass.
// - execution/mr-steps.ts: MR preparation at Clean (markClean), retryMr, approve (the push), the
//   merge request on the Git host; execution/mr-screen.ts the Merge request screen.
// - execution/handover-steps.ts: the hand-over to the user's checkout and its checks, the
//   sandbox's config lock.
// - execution/control.ts: pause and Resume, the usage-limit park, abort, reset,
//   Archive, the pass of merged jobs, exclusive, and the requests sf serve queues to a job's runner.
// - execution/archive.ts: the Archive with the ticket's active Task file, Merged — archive, and the
//   pass of merged jobs (the host's and the base's signals of a merge, merged_on_target).
// - execution/status.ts: check and status.
// - execution/workflow-dispatch.ts: the engine each job runs on (ExecutionOptions.engine, else
//   the engine its claim froze) and the runner's apply, resume, recover, idle and stop by engine;
//   execution/workflow-dispatch-recovery.ts the workflow's side (validation, pickup, pins, reset);
//   execution/working-messages.ts a message to a working job of the workflow engine.
// - execution/dto.ts: the data shapes Execution's calls return or take.
// - execution/errors.ts: the codes sf accept and sf retry take on, and the shared refusals.
// - execution/prompts.ts: the first prompt and the notes the Implementer is given.
// - execution/events.ts: the tests event of the job's stream.
// - execution/test-step.ts: MR preparation's test step (MrPart's): the run of the workspace's
//   test command and its end.
// - execution/last-review-step.ts: the last review after a clean round (ReviewsPart's): its run and
//   its end, and MR preparation's wait for it.
// - execution/shared.ts: the helpers and runtime types more than one part uses.
// - execution/auto-land.ts: sf serve's automatic landing of the factory's own ready jobs (autoLand);
//   execution/auto-land-recovery.ts its recovery of a pushed job (ControlPart's recover_landing).
// The Implementer session of each job works in the job's own worktree and publishes an iteration
// (Report, Patch and the file list) when the session goes idle; then the Claude review of that
// iteration runs (src/review.ts), and after a clean one the Codex gate (src/gate.ts); the
// deciding verdict takes the path of requestFix or markClean; a clean one first runs the
// simplification pass (src/simplify.ts) when the job had review fixes.
// Several jobs of one workspace run at the same time; the run queue (src/queue.ts) limits
// only the starts it makes itself to max_running running jobs of every workspace (a start by hand
// always goes). The Git operations on the shared checkout are serialized per workspace, across
// processes. Each job's turns, reviews and gate run in the job's runner
// (src/runner.ts), a detached `sf run` with an Execution of its own in runner mode: sf serve
// creates the job at start, queues the requests that need a turn or a review (the first turn, say,
// a Fix section, Clean, the retry of a review, the override of the gate, the Retry of MR
// preparation, the Resume of a paused job) and waits for the runner's reply; abort, pause, restart
// and reset stop the runner first. approve and the merge request stay in sf serve. The user starts
// and approves (the dashboard, the CLI); no MCP tool reaches these methods.
import { type BugLink, BugLinks } from './bug-links.js';
import type { Config } from './config.js';
import { FactoryError } from './errors.js';
import type { Decision, LedgerEntry } from './ledger.js';
import type { StopBatch } from './stop-findings.js';
import type { ForgeKind } from './forge.js';
import { type OpenRequest, type ReviewThread, workspaceForge } from './forge-comments.js';
import { type Job, type JobMr, type JobState, type JobStore, type PauseStep, TERMINAL_STATES } from './jobs.js';
import type { Workspace } from './registry.js';
import { lockPath, type RunnerRequest, type RunnerWork } from './runner.js';
import { tryLock } from './pid-lock.js';
import { DEFAULT_PAGE_BYTES } from './repo-files.js';
import { factoryPrompt } from './prompts.js';
import { DENIED_TOOLS } from './rules.js';
import { endSession } from './session.js';
import { ControlPart } from './execution/control.js';
import { type Confirmation, type ConfirmActor, confirmScreenshots } from './execution/visual-confirm.js';
import { markLanded } from './execution/archive.js';
import { AutoLand, type AutoLandPorts } from './execution/auto-land.js';
import { Core } from './execution/core.js';
import type { CheckResult, ExclusiveScope, MrInput, MrOutcome, MrSaved, MrStatusOutcome, MrView, Resumed, Retired, StateListener } from './execution/dto.js';
import { type HandoverRunning, HandoverPart } from './execution/handover-steps.js';
import { MrPart } from './execution/mr-steps.js';
import type { RemoteBranch } from './execution/mr-landing.js';
import type { JobStorePort, LivePort, LockPort, NoticePort, RunnerPort, SettingsPort, StopPort } from './execution/ports.js';
import { ReviewsPart } from './execution/reviews.js';
import type { ExecutionOptions } from './execution/shared.js';
import { StartPart } from './execution/start.js';
import { StatusPart } from './execution/status.js';
import { TurnsPart } from './execution/turns.js';
import { type ArbiterOptions, WorkflowArbiter } from './execution/workflow-arbiter.js';
import type { VisualStepOptions } from './execution/workflow-visual.js';
import { type ClassicWork, WorkflowDispatch } from './execution/workflow-dispatch.js';
import { tellWorking, waitingMessages } from './execution/working-messages.js';
import { checkpointStore, WorkflowRecovery } from './execution/workflow-dispatch-recovery.js';
import type { RoundFix } from './execution/workflow-dispute-settlement.js';
import { replayCheckFix } from './execution/e2e-baseline.js';
import { retriedCheck } from './execution/workflow-command-adapters.js';
import { pendingFixLaunch } from './execution/continuation-effects.js';
import { withJournal } from './execution/continuation-journal.js';
import type { PushApproval } from './execution/delivery-effects.js';
import { checkAnswer, checkDecisionAuthority, type DecisionAuthority, listDecisions, type PendingDecision, type Resolved } from './execution/workflow-decisions.js';
import { type Admit, recordedReceipt } from './execution/workflow-confirmation.js';
import { guardedRetryAt } from './execution/workflow-guarded-retry.js';
import { type BatchAnswer, batchStale } from './workflow-decision-records.js';
import { readWorkflowConfirmation, type WorkflowConfirmationView, type WorkflowDecisionBatchReceipt } from './workflow-confirmation.js';

export { GATE_OVERRIDE_CODES, LEDGER_ACCEPT_CODES, MR_RETRY_CODES } from './execution/errors.js';
export { MERGED_EVERY_MS, MERGED_FIRST_MS } from './execution/archive.js';
export { changeNote, firstPrompt, imagesChangedNote } from './execution/prompts.js';
export { branchName, MAX_REPORT_BYTES, slugify } from './execution/shared.js';
export type { CheckResult, ExclusiveScope, MrInput, MrOutcome, MrSaved, MrStatusOutcome, MrView, Resumed, Retired, ReviewStatus, StateListener } from './execution/dto.js';
export type { HandoverRunning } from './execution/handover-steps.js';
export type { ExecutionOptions } from './execution/shared.js';

// The pickup's run of a consumed decision's classic route (ReplayAdapters.replayClassic), as the
// dispatch runs it live (WorkflowDispatch's #carryOut): a guarded stop's Retry on the workflow, never
// pinned (workflow-guarded-retry.ts); any other native command pinned (command) at its first change,
// in its journal. pin, journal, apply: Core.pinOnFirstChange, withJournal and the classic command.
type ClassicKind = 'accept' | 'simplify' | 'retry';
export const replayClassicRoute = (pin: (job: Job, work: () => Promise<unknown>) => Promise<unknown>, journal: (job: Job, key: string, work: () => Promise<unknown>) => Promise<unknown>,
  apply: (request: { kind: ClassicKind }) => Promise<unknown>) => (job: Job, key: string, kind: ClassicKind): Promise<unknown> =>
  (guardedRetryAt(job, { kind }) ? apply({ kind }) : journal(job, key, () => pin(job, () => apply({ kind }))));

// The parts some part built before them reaches late (the constructor's mutual pairs).
interface LateParts {
  turns: TurnsPart;
  mr: MrPart;
  control: ControlPart;
}

export class Execution implements RunnerWork {
  // The same store as the parts' (core.jobs).
  readonly jobs: JobStore;
  readonly #core: Core;
  readonly #config: Config;
  readonly #resolve: (name: string) => Promise<Workspace>;
  readonly #parts: { start: StartPart; turns: TurnsPart; reviews: ReviewsPart; mr: MrPart; handover: HandoverPart; control: ControlPart; status: StatusPart };
  readonly #dispatch: WorkflowDispatch;

  // handbook: the loaded Handbook text; MR preparation sends its Git rules and MR template, the
  // review its review rules.
  // options.arbiter: the runner's arbiter's session, environment, bwrap and notice sender (tests
  // give fixtures; src/execution/workflow-arbiter.ts's defaults otherwise). options.visual: the paired
  // screenshots' judgement session and scratch root (tests give fixtures; the configured Codex's otherwise).
  constructor(config: Config, resolve: (name: string) => Promise<Workspace>, onStateChange: StateListener = () => {}, handbook = '', options: ExecutionOptions & { arbiter?: ArbiterOptions; visual?: VisualStepOptions } = {}) {
    const core = new Core(config, resolve, onStateChange, handbook, options);
    // Core implements every port; each part takes only the ones it uses.
    const store: JobStorePort = core;
    const locks: LockPort = core;
    const sessions: LivePort = core;
    const runner: RunnerPort = core;
    const notice: NoticePort = core;
    const settings: SettingsPort = core;
    const stop: StopPort = core;
    // The parts are built in this order, each given the parts built before it as they are. Where
    // two parts call each other, the one built first reaches the other late, through wired, which
    // is filled only once every part is built and Core is bound; a call through it before then
    // throws. The mutual pairs, one per line, with the side that is bound late:
    // - start↔turns: start reaches turns late.
    // - start↔control: start reaches control late.
    // - turns↔reviews: reviews reaches turns late.
    // - turns↔mr: mr reaches turns late.
    // - turns↔control: turns reaches control late.
    // - reviews↔mr: reviews reaches mr late.
    // - reviews↔control: reviews reaches control late.
    // - mr↔handover: handover reaches mr late.
    // - mr↔control: mr reaches control late.
    // - Core↔handover: Core.afterSession reaches handover.clearAfter through bindClearAfter.
    let wired: LateParts | undefined;
    const late = <K extends keyof LateParts>(name: K): LateParts[K] => {
      if (wired === undefined) {
        throw new Error(`The ${name} part was called before src/execution.ts wired the parts.`);
      }
      return wired[name];
    };
    const status = new StatusPart(store, sessions, settings);
    const handover = new HandoverPart(store, locks, settings, {
      get mr() { return late('mr'); },
      status,
    });
    const reviews = new ReviewsPart(store, locks, sessions, runner, settings, stop, {
      get control() { return late('control'); },
      get mr() { return late('mr'); },
      status,
      get turns() { return late('turns'); },
    });
    const start = new StartPart(store, locks, runner, settings, {
      get control() { return late('control'); },
      handover,
      reviews,
      get turns() { return late('turns'); },
    });
    const mr = new MrPart(store, locks, sessions, runner, notice, settings, stop, {
      get control() { return late('control'); },
      handover,
      reviews,
      start,
      status,
      get turns() { return late('turns'); },
      ...(options.visual !== undefined ? { visual: options.visual } : {}),
    });
    const turns = new TurnsPart(store, locks, sessions, runner, settings, stop, {
      get control() { return late('control'); },
      handover,
      mr,
      reviews,
      start,
    });
    const control = new ControlPart(store, locks, sessions, runner, settings, stop, { handover, mr, reviews, start, turns });
    core.bindClearAfter((workspace, except, log) => handover.clearAfter(workspace, except, log));
    wired = { turns, mr, control };
    this.#parts = { start, turns, reviews, mr, handover, control, status };
    // The runner's work by engine (execution/workflow-dispatch.ts): the classic part's, and the
    // workflow's side for a job whose run is on the workflow engine.
    // Nothing runs but, perhaps, a screenshot judgement (mr.judgements): no state change, review, last review or turn.
    const settledButAdvice = (): boolean => core.pending === 0 && core.reviews.size === 0 && !reviews.lastReviewRuns() && ![...core.live.values()].some((live) => live.session.busy);
    const classic: ClassicWork = {
      apply: (request) => control.apply(request),
      tellWorking: (say) => tellWorking({ store, locks, sessions }, runner.runnerJob(), say),
      resume: () => control.resume(),
      recover: async () => undefined,
      stop: () => control.stop(),
      // A screenshot judgement keeps the runner, never as a running review: requests go on meanwhile, and
      // sf serve counts a runner kept by it alone (advisory) as settled for delivery, leaving it running.
      get idle() {
        return settledButAdvice() && !mr.judgements.judging();
      },
      get advisory() {
        return settledButAdvice() && mr.judgements.judging();
      },
    };
    const runnerJob = async (): Promise<Job | undefined> => (options.runner === undefined ? undefined : core.jobs.read(options.runner.workspace, options.runner.ticket));
    // The replay of an interrupted turn, as Resume sends it: "Continue where you stopped." on the job's
    // session; with session fresh (the recorded session is not available), the job's session ended and
    // cleared first, and a new one gets the turn's prompt (ControlPart.resumePrompt) and the images.
    // refused: the prompt a sandbox refusal kept from every session (agent-holds.ts's refusedPrompt), sent
    // again as it was recorded, composed already; a message of the user that was its turn's prompt goes
    // again as that message while it waits (working-messages.ts), so that turn is not told it once more.
    const resend = async (job: Job, replace: () => Promise<void>, session: 'resume' | 'fresh', refused?: string): Promise<void> => {
      const key = `${job.workspace}/${job.ticket}`;
      if (core.live.get(key)?.session.busy === true) {
        return;
      }
      const workspace = await core.resolve(job.workspace);
      await replace();
      if (await control.recovery.finishMerge(job)) { // a landing's merge conflict turn that had ended: its Fix goes on instead
        return;
      }
      let current = job;
      if (session === 'fresh' && job.session_id !== null) {
        await endSession(core.live, key);
        current = { ...job, session_id: null };
        await core.jobs.write(current);
      }
      const blocks = current.session_id === null ? reviews.imageRefs(current, (await core.jobs.readTaskCopy(job.workspace, job.ticket)) ?? '') : [];
      const prompt = refused ?? factoryPrompt(await control.resumePrompt(current, ''), job.ticket, job.iteration + 1, turns.imagesLine(current), job.base_commit, workspace.testCommand !== undefined);
      // A journaled Fix launch cut before its prompt: the resent turn is keyed with it (its launch's proof).
      const launch = await pendingFixLaunch({ store: core, locks: core, settings: core }, job);
      // Known by its words: a message's turn has them alone as its prompt, and of two alike the older one goes first, as it did.
      const waiting = refused === undefined ? [] : await waitingMessages(core.jobs.dir(job.workspace, job.ticket)).catch((error: unknown) => (console.error(error), []));
      const message = waiting.find(({ text }) => text === refused);
      turns.session(current, workspace).send(prompt, DENIED_TOOLS, blocks, message === undefined ? 'factory' : 'user', undefined, message?.say, launch);
    };
    // A batched Yes's admission of its last continuation off the workflow (workflow-confirmation.ts's Admit): the native handler's own
    // checks with no effect: the Retry's whole (MrPart.admitRetry: sf serve's and the runner's, its clean verdict included), an Accept's
    // or a Skip's before anything is written (ReviewsPart.admitAccept: its clean review and marked paths), another command's state checks,
    // the classic going on's on the projected ledger, a triage selection's Fix from the stop at the step it routes to.
    const admit: Admit = async (job, request) => {
      await (request.kind === 'go_on' ? turns.admitGoOn(job, request.ledger) : request.kind === 'triage_fix' ? turns.admitFix(job, request.step) : request.kind === 'retry' ? mr.admitRetry(job) : request.kind === 'accept' ? reviews.admitAccept(job) : control.checkRequest(job, request));
    };
    const adapters = {
      resend,
      admit,
      goOn: (job: Job, ledger: LedgerEntry[]) => turns.goOn(job, ledger),
      // A dispute's settlement on the frozen workflow (src/execution/workflow-dispute-settlement.ts): the user's Fix from its stop,
      // over the limits, or the review's own (round: its counts and decision row), under them; the iteration's stored round judged again; that round applied (Clean).
      settleFix: (job: Job, content: string, ledger: LedgerEntry[], round?: RoundFix) => (round === undefined ? turns.fix(job, content, { ledger, fromStop: true, byUser: true }, { by: { command: 'settle', actor: 'user' } })
        : turns.fix(job, content, { ledger, fromStop: true, counts: round.counts }, round.note)),
      savedRound: (job: Job) => reviews.savedRound(job),
      // Unless the pickup's own replay started it already (a change published at the commit for a review).
      resumeRound: async (job: Job) => (sessions.reviews.has(`${job.workspace}/${job.ticket}`) ? undefined : reviews.startReview(job)),
      // An open stock continuation's classic handler run again under it (its effects found by its key).
      replay: (job: Job, key: string, request: Exclude<RunnerRequest, { kind: 'turn' }>) => core.continueOnFirstChange(job, key, () => control.apply(request)),
      // A consumed decision's classic route run again as the dispatch runs it live (replayClassicRoute).
      replayClassic: replayClassicRoute((job, work) => core.pinOnFirstChange(job, 'command', work), (job, key, work) => withJournal(core.jobs, config.stateDir, job, key, work), (request) => control.apply(request)),
      // MR preparation from its first step not settled, a Retry's check whose new result is not bound yet included (fresh: the e2e run
      // of a claim that opts into the E2E comparison, replaced by the recovery, runs again whatever its record says).
      replayPreparation: async (job: Job, captureSince?: string, fresh?: 'e2e') => mr.replayPreparation(job, captureSince, fresh ?? retriedCheck(await (await checkpointStore({ store: core, locks: core, settings: core }, job)).load())),
      // The paired screenshots' replay: the MR draft validated again, a published capture settled, an interrupted one captured again.
      replayVisual: (job: Job) => mr.replayVisual(job),
      // The last review's triage: a selection's Fix from its stop (the evaluator admitted it over the limits), a dismissal's MR preparation up to its commit.
      triageFix: (job: Job, content: string, byUser: boolean) => turns.fix(job, content, { fromStop: true, byUser, overLimit: true }),
      resumePrecommit: (job: Job) => mr.replayPreparation(job),
      // A turn's decision applied, its publication cut off: the job to awaiting_review and its review round.
      republishTurn: async (job: Job) => reviews.startReview(await core.transition(job, 'awaiting_review', 'publish')),
      // A check's Fix decision applied, its turn never sent: the Fix of the failed run (src/execution/e2e-baseline.ts's replayCheckFix:
      // the compared E2E Fix of an opted-in e2e failure's verified fixable comparison, else the guarded recovery stop; otherwise the
      // classic Tests or E2E Fix), or, with no failed run, the Fix a merge's conflict saved.
      replayCheckFix: (job: Job) => replayCheckFix({ store, locks, settings }, job, (fixed, content, fixOptions, note) => turns.fix(fixed, content, fixOptions, note), (saved) => turns.resumeFix(saved)),
    };
    const side = new WorkflowRecovery({ store, locks, settings }, () => runner.runnerJob(), () => control.apply({ kind: 'resume', message: '' }), (job, request) => control.checkRequest(job, request), adapters);
    // The arbiter runs in a job's runner only (src/execution/workflow-arbiter.ts); the classic part's
    // work is the runner's other work it waits for before freezing the run's batches (a screenshot
    // judgement is advice and stages no request: the arbiter does not wait for it, or a runner kept by
    // one alone would never count as advisory), whose preflight admits a continuation off the workflow
    // by the native handler's own checks (admit).
    const arbiter = options.runner === undefined ? undefined : new WorkflowArbiter({ store, locks, settings }, {
      jobDir: core.jobs.dir(options.runner.workspace, options.runner.ticket), working: () => !settledButAdvice(), admit, ...options.arbiter,
    });
    this.#dispatch = new WorkflowDispatch(classic, side, core.engine, runnerJob, (job, kind, work) => core.pinOnFirstChange(job, kind, work), (job, key, work) => core.continueOnFirstChange(job, key, work), arbiter);
    this.#core = core;
    this.#config = config;
    this.#resolve = resolve;
    this.jobs = core.jobs;
    this.admission = admit;
  }

  // A batched Yes's admission of its last continuation off the workflow, as the freeze, the answer and
  // the pickup's replay run it (the native handlers' own checks with no effect).
  readonly admission: Admit;

  // Runner mode: no turn runs or waits, no review, gate or last review runs, no state change is in
  // progress.
  get idle(): boolean {
    return this.#dispatch.idle;
  }

  // Runner mode: nothing runs but advisory work (a screenshot judgement), which delivery does not wait for.
  get advisory(): boolean {
    return this.#dispatch.advisory;
  }

  // execution/start.ts in sf serve (its start's recovery); in runner mode the runner's pickup of a
  // workflow job after each lock it takes (execution/workflow-dispatch.ts).
  recover(options: { startRunners?: boolean } = {}): Promise<void> {
    return this.#core.runners === undefined ? this.#dispatch.recover() : this.#parts.start.recover(options);
  }

  // Runner mode: the workflow's unreconciled stock continuations, before the request given (RunnerWork's).
  async reconcile(request?: RunnerRequest): Promise<void> {
    if (this.#core.runners === undefined) {
      await this.#dispatch.reconcile(request);
    }
  }

  // Runner mode: the journaled continuations whose effects all have their proof, finalized before the runner lets go (RunnerWork's).
  async finalize(): Promise<void> {
    if (this.#core.runners === undefined) {
      await this.#dispatch.finalize();
    }
  }

  // Runner mode: a held Say's journal binding (RunnerWork's), its delivery then proved by the journal's evidence.
  sayBinding(id: string): Promise<{ sha256: string; continuation: string } | undefined> {
    return this.#core.runners === undefined ? this.#dispatch.sayBinding(id) : Promise.resolve(undefined);
  }

  // The catch-up after an update: runners for the resumable jobs recover() left alone.
  ensureResumable(): Promise<void> {
    return this.#parts.start.ensureResumable();
  }

  // canary: sf start --workflow-canary (src/workspace-engine.ts); every other start takes the workspace's engine.
  start(workspaceName: string, ticket: string, { queued = false, canary = false }: { queued?: boolean; canary?: boolean } = {}): Promise<{ branch: string; state: JobState; check_after_minutes: number; worktree: string }> {
    return this.#parts.start.start(workspaceName, ticket, { queued, canary });
  }

  fetchBase(workspaceName: string, base: string): Promise<void> {
    return this.#parts.start.fetchBase(workspaceName, base);
  }

  restart(workspaceName: string, ticket: string, keepFiles = false): Promise<{ branch: string; state: JobState; check_after_minutes: number; worktree: string; archived: string; branch_deleted: string | null; kept: string[] }> {
    return this.#parts.start.restart(workspaceName, ticket, keepFiles);
  }

  // execution/turns.ts
  requestFix(workspaceName: string, ticket: string, content: string): Promise<{ iteration: number; check_after_minutes: number }> {
    return this.#parts.turns.requestFix(workspaceName, ticket, content);
  }

  say(workspaceName: string, ticket: string, message: string): Promise<{ state: JobState; queued: boolean }> {
    return this.#parts.turns.say(workspaceName, ticket, message);
  }

  // sf quickfix: one turn, then MR preparation without a review round while the change stays small.
  quickFix(workspaceName: string, ticket: string, message: string): Promise<{ state: JobState; queued: boolean }> {
    return this.#parts.turns.quickFix(workspaceName, ticket, message);
  }

  // The dashboard's Send and Dismiss of the last review's comments (src/last-review-choices.ts):
  // Send gives the stored texts of the shown comments the page chose, by id, to say; shownIds: every
  // comment the page showed, the ones not chosen dismissed with the Send.
  sendLastReview(workspaceName: string, ticket: string, iteration: number, ids: string[], shownIds: string[]): Promise<{ state: JobState; queued: boolean }> {
    return this.#parts.turns.sendLastReview(workspaceName, ticket, iteration, ids, shownIds);
  }

  dismissLastReview(workspaceName: string, ticket: string, iteration: number, ids: string[]): Promise<{ dismissed: number }> {
    return this.#parts.turns.dismissLastReview(workspaceName, ticket, iteration, ids);
  }

  // execution/reviews.ts
  retryReview(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number }> {
    return this.#parts.reviews.retryReview(workspaceName, ticket);
  }

  acceptGate(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; branch: string }> {
    return this.#parts.reviews.acceptGate(workspaceName, ticket);
  }

  // sf settle of one ledger entry, or the dashboard's batch of a stop's offered findings (src/stop-findings.ts).
  settle(workspaceName: string, ticket: string, id: string, decision: Decision, note?: string): Promise<{ state: JobState; id: string; status: string; waiting: string[] }>;
  settle(workspaceName: string, ticket: string, batch: StopBatch): Promise<{ state: JobState }>;
  settle(workspaceName: string, ticket: string, first: string | StopBatch, decision: Decision = 'accept', note = ''): Promise<unknown> {
    return typeof first === 'string' ? this.#parts.reviews.settle(workspaceName, ticket, first, decision, note) : this.#parts.reviews.settle(workspaceName, ticket, first);
  }

  // sf decision list: the job's pending workflow decision requests, as its checkpoint loads (none on
  // a classic job), each with a follow-up's bound rerun as the sf decision resolve command that
  // answers it (its configured action). The arbiter's proposals are shown only as frozen batches
  // (decisionConfirmation: frozen before display, none while an urgent request is unresolved).
  async listDecisions(workspaceName: string, ticket: string): Promise<Array<PendingDecision & { rerun?: string }>> {
    const core = this.#core;
    const ports = { store: core, locks: core, settings: core };
    const job = await core.job(workspaceName, ticket);
    const pending = await listDecisions(ports, job);
    const checkpoint = pending.length === 0 ? undefined : await (await checkpointStore(ports, job)).load();
    return pending.map((decision) => {
      const entry = checkpoint?.decision_requests?.[decision.id];
      const rerun = entry?.request.cause.kind === 'follow_up' && entry.consumed === null ? entry.request.offers.find((offer) => offer.handler === 'rerun_review') : undefined;
      return { ...decision, ...(rerun === undefined ? {} : { rerun: `sf decision resolve ${workspaceName} ${ticket} ${decision.id} ${decision.head ?? 'none'} ${rerun.action} null <reason...>` }) };
    });
  }

  // sf decision list's batches and manual follow-ups, and the job page's: src/workflow-confirmation.ts's view.
  async decisionConfirmation(workspaceName: string, ticket: string): Promise<WorkflowConfirmationView | null> {
    return readWorkflowConfirmation(this.#core.jobs, await this.#core.job(workspaceName, ticket));
  }

  // sf decision resolve: the user's answer, authorized only by sf serve's local CLI socket handler
  // (authority: issueDecisionAuthority's, src/ipc-handlers.ts; any other caller, MCP and the
  // dashboard among them, gets decision_authority_required), the trusted actor set here, queued to
  // the job's runner after ControlPart.request's guard. On a finished job (no runner serves it) only
  // a request already consumed is answered, here: an exact repeat gets its receipt (read from the
  // checkpoint), any other valid answer is kept as history only (resolveRequest's rules), written
  // under the job's runner lock, which sf serve takes for the write; no continuation runs.
  async resolveDecision(workspaceName: string, ticket: string, answer: { request: string; head: string | null; action: string; payload: unknown; reason: string }, authority?: DecisionAuthority): Promise<Resolved['result']> {
    checkDecisionAuthority(authority, ['local_cli']);
    const core = this.#core;
    const job = await core.job(workspaceName, ticket);
    if (!TERMINAL_STATES.includes(job.state)) {
      return this.#parts.control.request(workspaceName, ticket, { kind: 'resolve_decision', ...answer, actor: 'user' }) as Promise<Resolved['result']>;
    }
    const store = await checkpointStore({ store: core, locks: core, settings: core }, job);
    const checkpoint = await store.load();
    checkAnswer(checkpoint, answer);
    const input = { requestId: answer.request, priorHead: answer.head, action: answer.action, payload: answer.payload, actor: 'user', at: new Date().toISOString(), reason: answer.reason };
    const receipt = await store.findReceipt(input);
    const entry = checkpoint?.decision_requests?.[answer.request];
    // A consumed Stop whose job was aborted before its runner marked it: the receipt finishes it.
    const finished = receipt !== undefined && job.state === 'aborted' && entry?.consumed === receipt.id && !entry.continued
      && entry.request.offers.find((offer) => offer.action === receipt.action)?.handler === 'stop';
    if (receipt !== undefined && !finished) {
      return { request_id: answer.request, resolution_id: receipt.id, state: job.state };
    }
    if (entry?.consumed == null) {
      throw new FactoryError('invalid_state', `The job is ${job.state}: only an answered decision request takes a further answer, kept as history.`);
    }
    const taken = await tryLock(lockPath(core.jobs.dir(workspaceName, ticket)));
    if (!('held' in taken)) {
      throw new FactoryError('invalid_state', 'The job\'s runner lock is held: try again once its runner has ended.');
    }
    try {
      if (finished) {
        await store.markDecisionContinued(answer.request);
        return { request_id: answer.request, resolution_id: receipt.id, state: job.state };
      }
      const { resolution } = await store.resolveDecisionRequest(input);
      return { request_id: answer.request, resolution_id: resolution.id, state: job.state };
    } finally {
      await taken.held.release();
    }
  }

  // sf decide and the dashboard's answer: the user's Yes or No to a frozen decision batch
  // (src/execution/workflow-confirmation.ts). The authority is checked before anything is read: the
  // local CLI's or the dashboard's batch authority (src/dashboard-posts.ts); MCP and the agents hold
  // none (decision_authority_required). An exact repeat of the recorded answer gets its receipt here,
  // in any state (a Yes's member a cut left is its runner's pickup's to carry out); a selector the job's current run does not hold, or another answer, is
  // decision_batch_stale; a new answer is queued to the job's runner (ControlPart.request), actor user.
  async confirmDecisionBatch(workspaceName: string, ticket: string, batchId: string, answer: BatchAnswer, authority?: DecisionAuthority): Promise<WorkflowDecisionBatchReceipt> {
    checkDecisionAuthority(authority, ['local_cli', 'dashboard_batch']);
    const core = this.#core;
    const job = await core.jobs.read(workspaceName, ticket);
    if (job === undefined) {
      // A job reset or archived: its run's selectors are retired.
      throw batchStale();
    }
    const receipt = await recordedReceipt({ store: core, locks: core, settings: core }, job, batchId, answer);
    return receipt ?? (this.#parts.control.request(workspaceName, ticket, { kind: 'confirm_decision_batch', batch: batchId, answer, actor: 'user' }) as Promise<WorkflowDecisionBatchReceipt>);
  }

  simplify(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; check_after_minutes: number }> {
    return this.#parts.reviews.simplify(workspaceName, ticket);
  }

  // execution/mr-steps.ts
  markClean(workspaceName: string, ticket: string, sensitive: string[] = []): Promise<{ state: JobState; iteration: number; branch: string }> {
    return this.#parts.mr.markClean(workspaceName, ticket, sensitive);
  }

  retryMr(workspaceName: string, ticket: string): Promise<MrOutcome | { state: JobState; iteration: number; branch: string }> {
    return this.#parts.mr.retryMr(workspaceName, ticket);
  }

  // approved: the run (the job's created_at) and the full commit the user approved: the dashboard sends
  // both as its page showed them; sf approve and sf mr create --commit give the commit, for the job's run
  // as it is when the request comes. A workflow claim pushes only with them (src/execution/mr-guards.ts's
  // checkPushApproval); a classic claim ignores them.
  async approve(workspaceName: string, ticket: string, asIs = false, approved?: { run?: string; commit: string }): Promise<MrOutcome> {
    return this.#parts.mr.approve(workspaceName, ticket, asIs, undefined, await this.#approvalOf(workspaceName, ticket, approved));
  }

  async createMergeRequest(workspaceName: string, ticket: string, approved?: { run?: string; commit: string }): Promise<MrOutcome> {
    return this.#parts.mr.createMergeRequest(workspaceName, ticket, undefined, undefined, await this.#approvalOf(workspaceName, ticket, approved));
  }

  // The approval a request carries: its run, else the job's run when it is asked; none without a commit.
  async #approvalOf(workspaceName: string, ticket: string, approved: { run?: string; commit: string } | undefined): Promise<PushApproval | undefined> {
    if (approved === undefined) {
      return undefined;
    }
    const run = approved.run ?? (await this.jobs.read(workspaceName, ticket).catch(() => undefined))?.created_at;
    return run === undefined ? undefined : { run, oid: approved.commit };
  }

  mergeRequestView(workspaceName: string, ticket: string): Promise<MrView | undefined> {
    return this.#parts.mr.mergeRequestView(workspaceName, ticket);
  }

  saveMr(workspaceName: string, ticket: string, input: MrInput): Promise<MrSaved> {
    return this.#parts.mr.saveMr(workspaceName, ticket, input);
  }

  resetMr(workspaceName: string, ticket: string): Promise<MrSaved> {
    return this.#parts.mr.resetMr(workspaceName, ticket);
  }

  mergeMergeRequest(workspaceName: string, ticket: string): Promise<{ state: JobState; branch: string; mr: JobMr; remote_branch: RemoteBranch }> {
    return this.#parts.mr.mergeMergeRequest(workspaceName, ticket);
  }

  mergeRequestStatus(workspaceName: string, ticket: string): Promise<MrStatusOutcome> {
    return this.#parts.mr.mergeRequestStatus(workspaceName, ticket);
  }

  mergeRequestHost(workspaceName: string): Promise<{ host: ForgeKind | null; reason: string | null }> {
    return this.#parts.mr.mergeRequestHost(workspaceName);
  }

  // The reads of a workspace's merge requests on its Git host (src/forge-comments.ts), when the
  // user asks: no job, nothing written to the host.
  async openMergeRequests(workspaceName: string): Promise<OpenRequest[]> {
    return (await workspaceForge(this.#config, this.#resolve, workspaceName)).openRequests();
  }

  async mergeRequestThreads(workspaceName: string, number: number): Promise<ReviewThread[]> {
    checkMrNumber(number);
    return (await workspaceForge(this.#config, this.#resolve, workspaceName)).threads(number);
  }

  // execution/handover-steps.ts
  afterTaskCheck(workspaceName: string, ticket: string): Promise<void> {
    return this.#parts.handover.afterTaskCheck(workspaceName, ticket);
  }

  afterJobChange(job: Job, from: JobState | null): Promise<void> {
    return this.#parts.handover.afterJobChange(job, from);
  }

  handOverLocked(workspace?: string): Promise<void> {
    return this.#parts.handover.handOverLocked(workspace);
  }

  // The hand-over operations running in this process now (sf serve's serve-busy).
  handoversRunning(): HandoverRunning[] {
    return this.#parts.handover.running();
  }

  // The merge checks running in this process now: all that sf serve's own process keeps in Core.reviews.
  mergeChecksRunning(): number {
    return this.#core.reviews.size;
  }

  handover(workspaceName: string, ticket: string): Promise<{ state: JobState; branch: string }> {
    return this.#parts.handover.handover(workspaceName, ticket);
  }

  takeback(workspaceName: string, ticket: string): Promise<{ state: JobState; branch: string; worktree: string }> {
    return this.#parts.handover.takeback(workspaceName, ticket);
  }

  handedDone(workspaceName: string, ticket: string): Promise<{ state: JobState; branch: string; commit?: string; same_tree?: boolean | null }> {
    return this.#parts.handover.handedDone(workspaceName, ticket);
  }

  // Merged — archive (sf handed-done --merged): a handed_over or pushed job marked merged and archived, without asking origin.
  markMerged(workspaceName: string, ticket: string): Promise<Retired & { state: JobState }> {
    return this.#parts.control.markMerged(workspaceName, ticket);
  }

  checkHandedOver(workspaceName: string, ticket: string, minIntervalMs = 0): Promise<{ state: JobState; branch: string; commit?: string; same_tree?: boolean | null }> {
    return this.#parts.handover.checkHandedOver(workspaceName, ticket, minIntervalMs);
  }

  // execution/control.ts
  exclusive<T>(work: (scope: ExclusiveScope) => Promise<T>): Promise<T> {
    return this.#parts.control.exclusive(work);
  }

  abort(workspaceName: string, ticket: string, discard: boolean): Promise<{ state: JobState; branch: string; discarded: boolean; worktree: string | null; error?: { code: string; message: string } }> {
    return this.#parts.control.abort(workspaceName, ticket, discard);
  }

  pause(workspaceName: string, ticket: string): Promise<{ state: JobState; branch: string; step: PauseStep | null }> {
    return this.#parts.control.pause(workspaceName, ticket);
  }

  limitReset(workspaceName: string, ticket: string, parkedAt: string, resume: boolean): Promise<'resumed' | 'waiting' | 'failed' | 'skipped'> {
    return this.#parts.control.limitReset(workspaceName, ticket, parkedAt, resume);
  }

  resumePaused(workspaceName: string, ticket: string, message = ''): Promise<Resumed> {
    return this.#parts.control.resumePaused(workspaceName, ticket, message);
  }

  reset(workspaceName: string, ticket: string): Promise<Retired> {
    return this.#parts.control.reset(workspaceName, ticket);
  }

  archiveFinished(workspaceName: string, ticket: string): Promise<Retired> {
    return this.#parts.control.archiveFinished(workspaceName, ticket);
  }

  archiveMergedJobs(): Promise<Job[]> {
    return this.#parts.control.archiveMergedJobs();
  }

  // sf serve's automatic landing (src/execution/auto-land.ts) on this Execution's parts: the push and
  // the merge request, the merge with its check's observer, the landing's mark, the Archive with the
  // landing's id, and the runner's recover_landing; the rest of its ports is sf serve's (serve).
  autoLand(serve: Omit<AutoLandPorts, 'stateDir' | 'jobs' | 'locks' | 'resolve' | 'createMergeRequest' | 'mergeMergeRequest' | 'markLanded' | 'archive' | 'recover'>): AutoLand {
    const { mr, control } = this.#parts;
    const core = this.#core;
    return new AutoLand({
      ...serve,
      stateDir: this.#config.stateDir, jobs: this.jobs, locks: core, resolve: (name) => core.resolve(name),
      // The landing's push is approved by the user's standing delegation (ADR 0006, decided by rule): the run and the
      // prepared commit the landing verified.
      createMergeRequest: (workspace, ticket, landing) => mr.createMergeRequest(workspace, ticket, { job: landing.job, attempt: landing.attempt, approval: landing.approval }, landing.id),
      mergeMergeRequest: (workspace, ticket, landing) => mr.mergeMergeRequest(workspace, ticket, landing),
      markLanded: (job, id, commit) => markLanded({ store: core, locks: core, settings: core }, job, id, commit),
      archive: (workspace, ticket, id) => control.archiveFinished(workspace, ticket, id),
      recover: (workspace, ticket, request) => control.request(workspace, ticket, { kind: 'recover_landing', ...request }),
    });
  }

  // The drain of the MR findings records (src/mr-findings.ts): the one under way, else a new one.
  drainFindings(): Promise<void> {
    return this.#parts.control.drainFindings();
  }

  // sf bug link (src/bug-links.ts), under the operation lock.
  linkBug(workspaceName: string, origin: string, bugId: string, reportedAt: string): Promise<{ written: boolean; link: BugLink }> {
    return this.#core.locked(() => new BugLinks(this.#config.stateDir, this.jobs, this.#resolve).link(workspaceName, origin, bugId, reportedAt));
  }

  // sf screenshots confirm and the job page's Confirm screenshots (src/execution/visual-confirm.ts), under the operation lock.
  confirmScreenshots(workspaceName: string, ticket: string, sha256: string, actor: ConfirmActor): Promise<Confirmation> {
    return confirmScreenshots({ store: this.#core, locks: this.#core }, workspaceName, ticket, sha256, actor);
  }

  // Runner mode, through execution/workflow-dispatch.ts: the classic part's, or the workflow's side.
  apply(request: RunnerRequest, id?: string): Promise<unknown> {
    return this.#dispatch.apply(request, id);
  }

  resume(): Promise<void> {
    return this.#dispatch.resume();
  }

  stop(): Promise<void> {
    return this.#dispatch.stop();
  }

  // execution/status.ts
  check(workspace: string, ticket: string, offset = 0, maxBytes = DEFAULT_PAGE_BYTES): Promise<CheckResult> {
    return this.#parts.status.check(workspace, ticket, offset, maxBytes);
  }

  status(workspace?: string, ticket?: string): Promise<Job[]> {
    return this.#parts.status.status(workspace, ticket);
  }
}

// A merge request number of the host reads: a whole number from 1, else invalid_content.
function checkMrNumber(number: number): void {
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new FactoryError('invalid_content', 'The merge request number must be a whole number from 1.');
  }
}
