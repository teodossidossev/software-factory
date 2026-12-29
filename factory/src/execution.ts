// Public job lifecycle operations. Each job's turns and reviews run in its own runner.
import { type BugLink, BugLinks } from './bug-links.js';
import type { Config } from './config.js';
import { FactoryError } from './errors.js';
import type { Decision, LedgerEntry } from './ledger.js';
import type { StopBatch } from './stop-findings.js';
import type { ForgeKind } from './forge.js';
import { type OpenRequest, type ReviewThread, workspaceForge } from './forge-comments.js';
import { type Job, type JobMr, type JobState, type JobStore, type PauseStep, TERMINAL_STATES } from './jobs.js';
import { MAX_SUMMARY_CHARS } from './last-review.js';
import type { Workspace } from './registry.js';
import { lockPath, type RunnerRequest, type RunnerWork } from './runner.js';
import { tryLock } from './pid-lock.js';
import { DEFAULT_PAGE_BYTES } from './repo-files.js';
import { factoryPrompt } from './prompts.js';
import { DENIED_TOOLS } from './rules.js';
import { endSession } from './session.js';
import type { Aborted } from './execution/abort-job.js';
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
import { type StartOptions, StartPart } from './execution/start.js';
import { StatusPart } from './execution/status.js';
import { TurnsPart } from './execution/turns.js';
import { type ArbiterOptions, WorkflowArbiter } from './execution/workflow-arbiter.js';
import type { VisualStepOptions } from './execution/workflow-visual.js';
import { type ClassicWork, refuseOldRun, WorkflowDispatch } from './execution/workflow-dispatch.js';
import { tellWorking, waitingMessages } from './execution/working-messages.js';
import { checkpointStore, WorkflowRecovery } from './execution/workflow-dispatch-recovery.js';
import type { RoundFix } from './execution/workflow-dispute-settlement.js';
import { replayCheckFix } from './execution/e2e-baseline.js';
import { retriedCheck } from './execution/workflow-command-adapters.js';
import { pendingFixLaunch } from './execution/continuation-effects.js';
import type { PushApproval } from './execution/delivery-effects.js';
import { checkAnswer, checkDecisionAuthority, type DecisionAuthority, listDecisions, type PendingDecision, type Resolved } from './execution/workflow-decisions.js';
import { type Admit, recordedReceipt } from './execution/workflow-confirmation.js';
import { type BatchAnswer, batchStale } from './workflow-decision-records.js';
import { readWorkflowConfirmation, type WorkflowConfirmationView, type WorkflowDecisionBatchReceipt } from './workflow-confirmation.js';

export { GATE_OVERRIDE_CODES, LEDGER_ACCEPT_CODES, MR_RETRY_CODES } from './execution/errors.js';
export { MERGED_EVERY_MS, MERGED_FIRST_MS } from './execution/archive.js';
export { changeNote, firstPrompt, imagesChangedNote } from './execution/prompts.js';
export { branchName, MAX_REPORT_BYTES, slugify } from './execution/shared.js';
export type { CheckResult, ExclusiveScope, MrInput, MrOutcome, MrSaved, MrStatusOutcome, MrView, Resumed, Retired, ReviewStatus, StateListener } from './execution/dto.js';
export type { HandoverRunning } from './execution/handover-steps.js';
export type { ExecutionOptions } from './execution/shared.js';

interface LateParts {
  turns: TurnsPart;
  mr: MrPart;
  control: ControlPart;
}

export class Execution implements RunnerWork {
  readonly jobs: JobStore;
  readonly #core: Core;
  readonly #config: Config;
  readonly #resolve: (name: string) => Promise<Workspace>;
  readonly #parts: { start: StartPart; turns: TurnsPart; reviews: ReviewsPart; mr: MrPart; handover: HandoverPart; control: ControlPart; status: StatusPart };
  readonly #dispatch: WorkflowDispatch;

  constructor(config: Config, resolve: (name: string) => Promise<Workspace>, onStateChange: StateListener = () => {}, handbook = '', options: ExecutionOptions & { arbiter?: ArbiterOptions; visual?: VisualStepOptions } = {}) {
    const core = new Core(config, resolve, onStateChange, handbook, options);
    const store: JobStorePort = core;
    const locks: LockPort = core;
    const sessions: LivePort = core;
    const runner: RunnerPort = core;
    const notice: NoticePort = core;
    const settings: SettingsPort = core;
    const stop: StopPort = core;
    // Reading a peer through a getter during construction throws until wiring is complete.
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
    const reviews = new ReviewsPart(store, locks, sessions, runner, core, stop, {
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
    const settledButAdvice = (): boolean => core.pending === 0 && core.reviews.size === 0 && !reviews.lastReviewRuns() && ![...core.live.values()].some((live) => live.session.busy);
    const classic: ClassicWork = {
      apply: (request) => control.apply(request),
      tellWorking: (say) => tellWorking({ store, locks, sessions }, runner.runnerJob(), say),
      resume: () => control.resume(),
      recover: async () => undefined,
      stop: () => control.stop(),
      // Screenshot judgement keeps the runner alive while delivery can treat it as settled.
      get idle() {
        return settledButAdvice() && !mr.judgements.judging();
      },
      get advisory() {
        return settledButAdvice() && mr.judgements.judging();
      },
    };
    const runnerJob = async (): Promise<Job | undefined> => (options.runner === undefined ? undefined : core.jobs.read(options.runner.workspace, options.runner.ticket));
    // Replay a refused prompt verbatim because the sandbox kept it from the agent.
    // When the session is lost, clear its ID before rebuilding the prompt and loading images.
    const resend = async (job: Job, replace: () => Promise<void>, session: 'resume' | 'fresh', refused?: string): Promise<void> => {
      const key = `${job.workspace}/${job.ticket}`;
      if (core.live.get(key)?.session.busy === true) {
        return;
      }
      const workspace = await core.resolve(job.workspace);
      await replace();
      // If the interrupted merge-conflict turn committed the merge, start its follow-up Fix.
      if (await control.recovery.finishMerge(job)) {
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
      // Use the journal's launch key so the replayed prompt proves the Fix was sent.
      const launch = await pendingFixLaunch({ store: core, locks: core, settings: core }, job);
      // Tag the prompt with the oldest queued Say with that text so delivery counts for that Say.
      const waiting = refused === undefined ? [] : await waitingMessages(core.jobs.dir(job.workspace, job.ticket)).catch((error: unknown) => (console.error(error), []));
      const message = waiting.find(({ text }) => text === refused);
      turns.session(current, workspace).send(prompt, DENIED_TOOLS, blocks, message === undefined ? 'factory' : 'user', undefined, message?.say, launch);
    };
    core.steps.bindHandOver({ syncTask: (workspace, job, text) => start.syncTask(workspace, job, text), resend, stopping: () => core.isStopping() });
    // For a Yes batch's last action outside the workflow, run its checks without applying it.
    const admit: Admit = async (job, request) => {
      await (request.kind === 'go_on' ? turns.admitGoOn(job, request.ledger) : request.kind === 'triage_fix' ? turns.admitFix(job, request.step) : request.kind === 'retry' ? mr.admitRetry(job) : request.kind === 'accept' ? reviews.admitAccept(job) : control.checkRequest(job, request));
    };
    const adapters = {
      walk: (job: Job) => reviews.startReview(job),
      resend,
      admit,
      settleFix: (job: Job, content: string, ledger: LedgerEntry[], round?: RoundFix) => (round === undefined ? turns.fix(job, content, { ledger, fromStop: true, byUser: true }, { by: { command: 'settle', actor: 'user' } })
        : turns.fix(job, content, { ledger, fromStop: true, counts: round.counts }, round.note)),
      savedRound: (job: Job) => reviews.savedRound(job),
      resumeRound: async (job: Job) => (sessions.reviews.has(`${job.workspace}/${job.ticket}`) ? undefined : reviews.startReview(job)),
      replay: (job: Job, key: string, request: Exclude<RunnerRequest, { kind: 'turn' }>) => core.continueOnFirstChange(job, key, () => control.apply(request)),
      // Replay a consumed Retry that has no command edge, using the live Retry handler.
      retry: () => control.apply({ kind: 'retry' }),
      // A replacement E2E comparison runs fresh even if the previous attempt left a result.
      // A retried check also runs again if its new result was never bound to the workflow.
      replayPreparation: async (job: Job, captureSince?: string, fresh?: 'e2e') => mr.replayPreparation(job, captureSince, fresh ?? retriedCheck(await (await checkpointStore({ store: core, locks: core, settings: core }, job)).load())),
      replayVisual: (job: Job) => mr.replayVisual(job),
      triageFix: (job: Job, content: string, byUser: boolean) => turns.fix(job, content, { fromStop: true, byUser, overLimit: true }),
      resumePrecommit: (job: Job) => mr.replayPreparation(job),
      republishTurn: async (job: Job) => reviews.startReview(await core.transition(job, 'awaiting_review', 'publish')),
      replayCheckFix: (job: Job) => replayCheckFix({ store, locks, settings }, job, (fixed, content, fixOptions, note) => turns.fix(fixed, content, fixOptions, note), (saved) => turns.resumeFix(saved)),
    };
    const side = new WorkflowRecovery({ store, locks, settings }, () => runner.runnerJob(), () => control.apply({ kind: 'resume', message: '' }), (job, request) => control.checkRequest(job, request), adapters);
    // Screenshot judgement is advisory, so it cannot delay the arbiter's batch freeze.
    const arbiter = options.runner === undefined ? undefined : new WorkflowArbiter({ store, locks, settings }, {
      jobDir: core.jobs.dir(options.runner.workspace, options.runner.ticket), working: () => !settledButAdvice(), admit, ...options.arbiter,
    });
    this.#dispatch = new WorkflowDispatch(classic, side, runnerJob, (job, key, work) => core.continueOnFirstChange(job, key, work), arbiter);
    this.#core = core;
    this.#config = config;
    this.#resolve = resolve;
    this.jobs = core.jobs;
    this.admission = admit;
  }

  readonly admission: Admit;

  get idle(): boolean {
    return this.#dispatch.idle;
  }

  // Delivery can proceed while the runner finishes advisory screenshot judgement.
  get advisory(): boolean {
    return this.#dispatch.advisory;
  }

  recover(options: { startRunners?: boolean } = {}): Promise<void> {
    return this.#core.runners === undefined ? this.#dispatch.recover() : this.#parts.start.recover(options);
  }

  async reconcile(request?: RunnerRequest): Promise<void> {
    if (this.#core.runners === undefined) {
      await this.#dispatch.reconcile(request);
    }
  }

  async finalize(): Promise<void> {
    if (this.#core.runners === undefined) {
      await this.#dispatch.finalize();
    }
  }

  // For a held Say, the continuation key and message hash tie delivery proof to that request.
  sayBinding(id: string): Promise<{ sha256: string; continuation: string } | undefined> {
    return this.#core.runners === undefined ? this.#dispatch.sayBinding(id) : Promise.resolve(undefined);
  }

  // Start missing runners after an update, including for jobs with unfinished effects.
  ensureResumable(): Promise<void> {
    return this.#parts.start.ensureResumable();
  }

  start(workspaceName: string, ticket: string, options: StartOptions = {}): Promise<{ branch: string; state: JobState; check_after_minutes: number; worktree: string }> {
    return this.#parts.start.start(workspaceName, ticket, options);
  }

  fetchBase(workspaceName: string, base: string): Promise<void> {
    return this.#parts.start.fetchBase(workspaceName, base);
  }

  restart(workspaceName: string, ticket: string, keepFiles = false): Promise<{ branch: string; state: JobState; check_after_minutes: number; worktree: string; archived: string; branch_deleted: string | null; kept: string[] }> {
    return this.#parts.start.restart(workspaceName, ticket, keepFiles);
  }

  requestFix(workspaceName: string, ticket: string, content: string): Promise<{ iteration: number; check_after_minutes: number }> {
    return this.#parts.turns.requestFix(workspaceName, ticket, content);
  }

  say(workspaceName: string, ticket: string, message: string): Promise<{ state: JobState; queued: boolean }> {
    return this.#parts.turns.say(workspaceName, ticket, message);
  }

  // Skip the review round if the quick fix stays small.
  quickFix(workspaceName: string, ticket: string, message: string): Promise<{ state: JobState; queued: boolean }> {
    return this.#parts.turns.quickFix(workspaceName, ticket, message);
  }

  // Send uses the stored comment text and dismisses the other comments the page showed.
  sendLastReview(workspaceName: string, ticket: string, iteration: number, ids: string[], shownIds: string[]): Promise<{ state: JobState; queued: boolean }> {
    return this.#parts.turns.sendLastReview(workspaceName, ticket, iteration, ids, shownIds);
  }

  dismissLastReview(workspaceName: string, ticket: string, iteration: number, ids: string[]): Promise<{ dismissed: number }> {
    return this.#parts.turns.dismissLastReview(workspaceName, ticket, iteration, ids);
  }

  retryReview(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number }> {
    return this.#parts.reviews.retryReview(workspaceName, ticket);
  }

  acceptGate(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; branch: string }> {
    return this.#parts.reviews.acceptGate(workspaceName, ticket);
  }

  settle(workspaceName: string, ticket: string, id: string, decision: Decision, note?: string): Promise<{ state: JobState; id: string; status: string; waiting: string[] }>;
  settle(workspaceName: string, ticket: string, batch: StopBatch): Promise<{ state: JobState }>;
  settle(workspaceName: string, ticket: string, first: string | StopBatch, decision: Decision = 'accept', note = ''): Promise<unknown> {
    return typeof first === 'string' ? this.#parts.reviews.settle(workspaceName, ticket, first, decision, note) : this.#parts.reviews.settle(workspaceName, ticket, first);
  }

  // An unconsumed follow-up can offer a ready-to-run CLI command for its bound rerun.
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

  // A pending urgent request hides ordinary batches. Only frozen proposals are shown.
  async decisionConfirmation(workspaceName: string, ticket: string): Promise<WorkflowConfirmationView | null> {
    return readWorkflowConfirmation(this.#core.jobs, await this.#core.job(workspaceName, ticket));
  }

  // Require local CLI authority before reading the job.
  // Finished jobs return exact receipts and record further answers to consumed requests as history.
  // On a finished job, take the runner lock to record history or mark a Stop request continued.
  async resolveDecision(workspaceName: string, ticket: string, answer: { request: string; head: string | null; action: string; payload: unknown; reason: string }, authority?: DecisionAuthority): Promise<Resolved['result']> {
    checkDecisionAuthority(authority, ['local_cli']);
    const core = this.#core;
    const job = await core.job(workspaceName, ticket);
    refuseOldRun(job);
    if (!TERMINAL_STATES.includes(job.state)) {
      return this.#parts.control.request(workspaceName, ticket, { kind: 'resolve_decision', ...answer, actor: 'user' }) as Promise<Resolved['result']>;
    }
    const store = await checkpointStore({ store: core, locks: core, settings: core }, job);
    const checkpoint = await store.load();
    checkAnswer(checkpoint, answer);
    const input = { requestId: answer.request, priorHead: answer.head, action: answer.action, payload: answer.payload, actor: 'user', at: new Date().toISOString(), reason: answer.reason };
    const receipt = await store.findReceipt(input);
    const entry = checkpoint?.decision_requests?.[answer.request];
    // If Stop already aborted the job, its receipt lets a retry mark the request continued.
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

  // Require CLI or dashboard batch authority before any read.
  // The current run's exact repeat returns its receipt even after the job finishes.
  // The runner's recovery carries out any confirmed member left unfinished.
  async confirmDecisionBatch(workspaceName: string, ticket: string, batchId: string, answer: BatchAnswer, authority?: DecisionAuthority): Promise<WorkflowDecisionBatchReceipt> {
    checkDecisionAuthority(authority, ['local_cli', 'dashboard_batch']);
    const core = this.#core;
    const job = await core.jobs.read(workspaceName, ticket);
    if (job === undefined) {
      throw batchStale();
    }
    refuseOldRun(job);
    const receipt = await recordedReceipt({ store: core, locks: core, settings: core }, job, batchId, answer);
    return receipt ?? (this.#parts.control.request(workspaceName, ticket, { kind: 'confirm_decision_batch', batch: batchId, answer, actor: 'user' }) as Promise<WorkflowDecisionBatchReceipt>);
  }

  simplify(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; check_after_minutes: number }> {
    return this.#parts.reviews.simplify(workspaceName, ticket);
  }

  markClean(workspaceName: string, ticket: string, sensitive: string[] = []): Promise<{ state: JobState; iteration: number; branch: string }> {
    return this.#parts.mr.markClean(workspaceName, ticket, sensitive);
  }

  // The words are optional. Only the stop that the job had at that time takes the answer: the time that
  // the page shows, or the present stop's for the CLI, so an answer that waits in line never meets a
  // later stop.
  async answerStep(workspaceName: string, ticket: string, answer: string, text: string, at?: string): Promise<unknown> {
    if (answer !== 'yes' && answer !== 'no') {
      throw new FactoryError('bad_request', 'Answer with yes or no.');
    }
    const words = text.trim();
    if (words.length > MAX_SUMMARY_CHARS) {
      throw new FactoryError('bad_request', `Write at most ${MAX_SUMMARY_CHARS} characters with the answer.`);
    }
    const stop = at ?? (await this.#core.job(workspaceName, ticket)).updated_at;
    return this.#parts.control.request(workspaceName, ticket, { kind: 'answer', answer, text: words, at: stop });
  }

  // byFactory: the factory asks by itself, which runs no command of a workspace's own step again.
  retryMr(workspaceName: string, ticket: string, byFactory = false): Promise<{ state: JobState; iteration: number; branch: string } | { state: JobState; decision: string }> {
    return this.#parts.mr.retryMr(workspaceName, ticket, byFactory);
  }

  // Push approval binds the run and full commit. If the CLI omits the run, use the current one.
  async approve(workspaceName: string, ticket: string, asIs = false, approved?: { run?: string; commit: string }): Promise<MrOutcome> {
    return this.#parts.mr.approve(workspaceName, ticket, asIs, undefined, await this.#approvalOf(workspaceName, ticket, approved));
  }

  async createMergeRequest(workspaceName: string, ticket: string, approved?: { run?: string; commit: string }): Promise<MrOutcome> {
    return this.#parts.mr.createMergeRequest(workspaceName, ticket, undefined, undefined, await this.#approvalOf(workspaceName, ticket, approved));
  }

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

  // Read the host directly without a job or any writes to the host.
  async openMergeRequests(workspaceName: string): Promise<OpenRequest[]> {
    return (await workspaceForge(this.#config, this.#resolve, workspaceName)).openRequests();
  }

  async mergeRequestThreads(workspaceName: string, number: number): Promise<ReviewThread[]> {
    checkMrNumber(number);
    return (await workspaceForge(this.#config, this.#resolve, workspaceName)).threads(number);
  }

  afterTaskCheck(workspaceName: string, ticket: string): Promise<void> {
    return this.#parts.handover.afterTaskCheck(workspaceName, ticket);
  }

  afterJobChange(job: Job, from: JobState | null): Promise<void> {
    return this.#parts.handover.afterJobChange(job, from);
  }

  handOverLocked(workspace?: string): Promise<void> {
    return this.#parts.handover.handOverLocked(workspace);
  }

  handoversRunning(): HandoverRunning[] {
    return this.#parts.handover.running();
  }

  // This count covers reviews in this process only.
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

  // Merged — archive takes the user's word without checking origin.
  markMerged(workspaceName: string, ticket: string): Promise<Retired & { state: JobState }> {
    return this.#parts.control.markMerged(workspaceName, ticket);
  }

  checkHandedOver(workspaceName: string, ticket: string, minIntervalMs = 0): Promise<{ state: JobState; branch: string; commit?: string; same_tree?: boolean | null }> {
    return this.#parts.handover.checkHandedOver(workspaceName, ticket, minIntervalMs);
  }

  exclusive<T>(work: (scope: ExclusiveScope) => Promise<T>): Promise<T> {
    return this.#parts.control.exclusive(work);
  }

  abort(workspaceName: string, ticket: string, discard: boolean): Promise<Aborted> {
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

  autoLand(serve: Omit<AutoLandPorts, 'stateDir' | 'jobs' | 'locks' | 'resolve' | 'createMergeRequest' | 'mergeMergeRequest' | 'markLanded' | 'archive' | 'recover'>): AutoLand {
    const { mr, control } = this.#parts;
    const core = this.#core;
    return new AutoLand({
      ...serve,
      stateDir: this.#config.stateDir, jobs: this.jobs, locks: core, resolve: (name) => core.resolve(name),
      // Standing delegation approves this run and commit (ADR 0006, Builtin authority).
      createMergeRequest: (workspace, ticket, landing) => mr.createMergeRequest(workspace, ticket, { job: landing.job, attempt: landing.attempt, approval: landing.approval }, landing.id),
      mergeMergeRequest: (workspace, ticket, landing) => mr.mergeMergeRequest(workspace, ticket, landing),
      markLanded: (job, id, commit) => markLanded({ store: core, locks: core, settings: core }, job, id, commit),
      archive: (workspace, ticket, id) => control.archiveFinished(workspace, ticket, id),
      recover: (workspace, ticket, request) => control.request(workspace, ticket, { kind: 'recover_landing', ...request }),
    });
  }

  // Reuse a drain already in progress. Failures are logged and the promise resolves.
  drainFindings(): Promise<void> {
    return this.#parts.control.drainFindings();
  }

  linkBug(workspaceName: string, origin: string, bugId: string, reportedAt: string): Promise<{ written: boolean; link: BugLink }> {
    return this.#core.locked(() => new BugLinks(this.#config.stateDir, this.jobs, this.#resolve).link(workspaceName, origin, bugId, reportedAt));
  }

  confirmScreenshots(workspaceName: string, ticket: string, sha256: string, actor: ConfirmActor): Promise<Confirmation> {
    return confirmScreenshots({ store: this.#core, locks: this.#core }, workspaceName, ticket, sha256, actor);
  }

  apply(request: RunnerRequest, id?: string): Promise<unknown> {
    return this.#dispatch.apply(request, id);
  }

  resume(): Promise<void> {
    return this.#dispatch.resume();
  }

  stop(): Promise<void> {
    return this.#dispatch.stop();
  }

  check(workspace: string, ticket: string, offset = 0, maxBytes = DEFAULT_PAGE_BYTES): Promise<CheckResult> {
    return this.#parts.status.check(workspace, ticket, offset, maxBytes);
  }

  status(workspace?: string, ticket?: string): Promise<Job[]> {
    return this.#parts.status.status(workspace, ticket);
  }
}

function checkMrNumber(number: number): void {
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new FactoryError('invalid_content', 'The merge request number must be a whole number from 1.');
  }
}
