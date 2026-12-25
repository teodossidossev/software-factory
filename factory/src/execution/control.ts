// The user's control of a job and the runner's requests: pause and Resume, the park on a usage
// limit and its reset, abort, reset, Archive (retire), Merged — archive and the pass of merged jobs, exclusive (the start
// screen's section under the lock), and the requests sf serve queues to a job's runner (request, apply, resume, stop),
// among them the move of a part onto its base that the pass of merged jobs asks for.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { changedImages, type ImageRef, jobAttachment, type JobAttachment, type ResolvedImage, resolveTaskImages, sameImages } from '../attachments.js';
import type { DecisionNote } from '../decision-records.js';
import { FactoryError } from '../errors.js';
import { GATE_REVIEWER } from '../gate.js';
import { recoverInterrupted } from '../implementer-results.js';
import { claudeReviews, type Job, type JobState, now, PAUSABLE_STATES, type PauseStep, RESUMABLE_STATES, TERMINAL_STATES } from '../jobs.js';
import { SIMPLIFIER } from '../ledger.js';
import { factoryPrompt } from '../prompts.js';
import { DENIED_TOOLS } from '../rules.js';
import { factoryRoots, reapOrphanedSandboxes } from '../sandbox-reaper.js';
import type { Workspace } from '../registry.js';
import { jobSkills, turnSkills } from '../skills.js';
import { actedVerdict, REVIEWER } from '../review.js';
import type { RunnerRequest } from '../runner.js';
import { withoutDropped } from '../stops.js';
import { readTask, TASK_DIR, taskDiff, taskSha256 } from '../task-file.js';
import { resolveParkLimit, type UsageLimit } from '../usage-limit.js';
import type { ResolvedLimit } from './review-round.js';
import { deleteBranch, removeWorktree } from '../worktree.js';
import type { ImplementerSession } from '../session.js';
import { type JobStorePort, type LivePort, type LockPort, lockedJob, type RunnerPort, type SettingsPort, type StopPort } from './ports.js';
import { archiveWithFindings, archiveWithTask, MergedPass } from './archive.js';
import { MrFindings } from '../mr-findings.js';
import { readCheckNotes } from './check-notes.js';
import type { ExclusiveScope, Resumed, Retired } from './dto.js';
import { checkNotInCheckout, cutPreparation } from './errors.js';
import { firstPrompt, imagesChangedNote, mergeConflictTurn, pendingFixBlock, readJobFindings, sessionBlocks } from './prompts.js';
import { exists, type FixOptions, gateSkipped } from './shared.js';
import { jobEngine, runEngine } from './workflow-dispatch.js';
import { workflowReplay } from './workflow-dispatch-recovery.js';
import { refuseStagedMeanwhile } from './workflow-decisions.js';
import { checkMrWorktree } from './mr-limit.js';
import { refuseDesignHold } from './workflow-design-proof.js';
import { checkDecisionRequest, classicDecision, queueRequest } from './workflow-confirmation.js';
import { recordSay } from '../user-actions.js';
import { checkLandingFence, type LandingRecovery, landingRecovery } from './auto-land-recovery.js';
import { abortJob, type Aborted } from './abort-job.js';

// What a park records beside its state change: given the resolved usage limit, the note of the park's decision row.
export type ParkEvidence = (limit: ResolvedLimit) => Promise<DecisionNote | undefined>;

// What ControlPart calls of the other parts, by just those methods.
export interface ControlHandover {
  leaveCheckout(job: Job, workspace: Workspace, pushed: boolean): Promise<Job>;
  markHandedDone(workspaceName: string, ticket: string, silent?: boolean, still?: (job: Job) => boolean): Promise<{ state: JobState; branch: string }>;
  takeback(workspaceName: string, ticket: string, silent?: boolean, still?: (job: Job) => boolean): Promise<{ state: JobState; branch: string; worktree: string }>;
  worktreePath(workspace: string, ticket: string): string;
}

export interface ControlMr {
  cancelMrText(workspaceName: string, ticket: string): Promise<void>;
  readonly judgements: { cancelJudgement(workspaceName: string, ticket: string): void; cancelJudgements(): void; drainJudgements(): Promise<void> };
  checkPrepareMr(job: Job, accepted?: boolean): boolean;
  checkRetryMr(job: Job): void;
  checkMove(job: Job): void;
  moveInRunner(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; branch: string }>;
  prepareMr(job: Job, sensitive: string[], options?: import('./mr-guards.js').PrepareMrOptions): Promise<{ state: JobState; iteration: number; branch: string }>;
  retryMrInRunner(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; branch: string }>;
  settled(workspaceName: string, ticket: string): Promise<void>;
  replayParkedMr(job: Job, pause: NonNullable<Job['paused']>): Promise<Job>; // a parked classic MR preparation's cut step again (mr-limit.ts): the job then
}

// The reviewer of an interrupted step's event: a review round's; none for an Implementer turn.
const REVIEWERS: Partial<Record<PauseStep, string>> = { review: REVIEWER, gate: GATE_REVIEWER, simplify: SIMPLIFIER };

export interface ControlReviews {
  acceptGateInRunner(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; branch: string }>;
  applySimplify(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; check_after_minutes: number }>;
  checkAcceptGate(job: Job): string;
  checkRetryReview(job: Job): void;
  checkSettle(job: Job, request: Extract<RunnerRequest, { kind: 'settle' }>): void;
  checkSimplify(job: Job): void;
  imageRefs(job: Job, task: string): ImageRef[];
  retryReviewInRunner(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number }>;
  settleInRunner(workspaceName: string, ticket: string, request: Extract<RunnerRequest, { kind: 'settle' }>): Promise<unknown>;
  startReview(job: Job): Promise<void>;
  stopLastReviews(): Promise<void>;
}

export interface ControlStart {
  copyTask(workspace: Workspace, job: Job): Promise<string | undefined>;
  recordTask(job: Job, content: string): Promise<Job>;
  removePlaceholders(cwd: string): Promise<string[]>;
  resumable(job: Job): Promise<boolean>;
  storeImages(job: Job, images: ResolvedImage[]): Promise<Job>;
  syncTask(workspace: Workspace, job: Job): Promise<Job>;
}

export interface ControlTurns {
  checkFix(job: Job): void;
  checkSay(job: Job, message: string): void;
  checkQuickFix(job: Job, message: string): void;
  quickFixInRunner(workspaceName: string, ticket: string, message: string): Promise<{ state: JobState; queued: boolean }>;
  fix(current: Job, content: string, options?: FixOptions, note?: DecisionNote): Promise<{ iteration: number; check_after_minutes: number }>;
  imagesLine(job: Job): { dir: string; names: string[] } | undefined;
  sayInRunner(workspaceName: string, ticket: string, message: string, reopens?: { id: string; note: string }): Promise<{ state: JobState; queued: boolean }>;
  session(job: Job, workspace: Workspace): ImplementerSession;
  withChange(prompt: string, ticket: string, change: { diff: string | undefined } | undefined): string;
}

export interface ControlPeers {
  readonly handover: ControlHandover;
  readonly mr: ControlMr;
  readonly reviews: ControlReviews;
  readonly start: ControlStart;
  readonly turns: ControlTurns;
}

export class ControlPart {
  readonly #store: JobStorePort;
  readonly #locks: LockPort;
  readonly #sessions: LivePort;
  readonly #runner: RunnerPort;
  readonly #settings: SettingsPort;
  readonly #stop: StopPort;
  // The parts it calls (src/execution.ts wires them).
  readonly #peers: ControlPeers;
  // The pass of merged jobs (its logged failures, its run under way) and Merged — archive, with this part's ports.
  readonly #mergedPass = new MergedPass(() => ({ store: this.#store, locks: this.#locks, settings: this.#settings,
    archive: (w, t) => this.archiveFinished(w, t), markHandedDone: (w, t, silent, still) => this.#peers.handover.markHandedDone(w, t, silent, still),
    takeback: (w, t, silent, still) => this.#peers.handover.takeback(w, t, silent, still), move: (w, t) => this.request(w, t, { kind: 'move' }), drainFindings: () => void this.drainFindings() }));
  // The drain of the MR findings records the pass starts (src/mr-findings.ts).
  readonly #findings = new MrFindings(() => ({ jobs: this.#store.jobs, resolve: this.#settings.resolve, forge: this.#settings.config.forge }));
  readonly recovery: LandingRecovery; // the automatic landing's recovery (auto-land-recovery.ts): recover_landing, its merge conflict turn's end

  constructor(store: JobStorePort, locks: LockPort, sessions: LivePort, runner: RunnerPort, settings: SettingsPort, stop: StopPort, peers: ControlPeers) {
    this.#store = store;
    this.#locks = locks;
    this.#sessions = sessions;
    this.#runner = runner;
    this.#settings = settings;
    this.#stop = stop;
    this.#peers = peers;
    this.recovery = landingRecovery(store, locks, settings, () => this.#peers);
  }

  // Runs work under the same lock as the job operations, for changes that must not interleave
  // with a start (the workspace registry and the ticket actions of the dashboard's start screen).
  // The scope lets the work retire a finished job inside the same lock acquisition. It closes
  // when the work settles, so a later call cannot reach a job created after it, and the lock is
  // held until every retirement started through it has settled, awaited by the work or not. A
  // retirement that fails fails the section: with the work's own error when the work failed too,
  // else with the retirement's (never a success the retirement did not have).
  exclusive<T>(work: (scope: ExclusiveScope) => Promise<T>): Promise<T> {
    return this.#locks.locked(async () => {
      let open = true;
      // Each started retirement as a promise that never rejects; the failures are kept here. The
      // handler is attached at once, so an unawaited failure is never an unhandled rejection.
      const started: Array<Promise<void>> = [];
      const failures: unknown[] = [];
      const scope: ExclusiveScope = {
        retireFinished: (workspaceName, ticket, landingId) => {
          if (!open) {
            return Promise.reject(new FactoryError('scope_closed', 'The exclusive section has ended; the job was not retired.'));
          }
          const retirement = this.#finishedJob(workspaceName, ticket, 'job_active').then((job) => this.#retire(job, landingId));
          started.push(retirement.then(() => undefined, (error: unknown) => {
            failures.push(error);
          }));
          return retirement;
        },
      };
      let result: T;
      try {
        result = await work(scope);
      } finally {
        open = false;
        await Promise.all(started);
      }
      if (failures.length > 0) {
        throw failures[0];
      }
      return result;
    });
  }

  async #logPlaceholders(job: Job, iteration: number, paths: string[]): Promise<void> {
    if (paths.length > 0) {
      await this.#store.jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration, type: 'placeholders_removed', paths });
    }
  }

  // Removes the placeholders and logs them under iteration (the turn's, as its messages are).
  async clean(job: Job, iteration: number, cwd: string): Promise<void> {
    try {
      await this.#logPlaceholders(job, iteration, await this.#peers.start.removePlaceholders(cwd));
    } catch (error) {
      console.error(error);
    }
  }

  // Cancels the job's running review, gate, simplification pass or test run (its abort kills the sandbox's process group); its outcome is then never applied.
  #cancelReview(key: string): void {
    this.#sessions.reviews.get(key)?.controller.abort();
    this.#sessions.reviews.delete(key);
  }

  // Ends the job (abort-job.ts): the runner stops (and with it the session, the review, the gate and a
  // run of the test command); the worktree stays unless discard, which removes it and the branch; a
  // failed hook's pending request is answered with the user's Stop.
  abort(workspaceName: string, ticket: string, discard: boolean): Promise<Aborted> {
    return abortJob({
      locks: this.#locks, store: this.#store, settings: this.#settings, settled: (workspace, name) => this.#peers.mr.settled(workspace, name), leaveCheckout: (job, workspace) => this.#peers.handover.leaveCheckout(job, workspace, false),
      endSession: (workspace, name) => this.endSession(workspace, name), clean: (job, iteration, cwd) => this.clean(job, iteration, cwd), discard: (checkout, job, worktree) => this.#discard(checkout, job, worktree),
    }, workspaceName, ticket, discard);
  }

  // sf pause: stops the job where it is, the way abort does (the runner stops, and with it
  // the turn, the review, the gate or the simplification pass and their processes), and the job
  // goes to paused with its worktree, branch, session, iterations, ledger and events. A review round
  // that ran is thrown away, recorded as interrupted (never as a verdict), and runs again on Resume.
  // A step that ended on its own as the runner stopped leaves the job as it left it. MR preparation is
  // paused where the job's next runner would go on with it (workflowReplay: on the workflow engine, at
  // any step but a delivery step); its cut step has no result and runs again on Resume. The runner is
  // another process, so the job is judged again once it stopped: one left in an MR preparation no
  // runner goes on with (a classic one that had begun, a commit) goes to the user (mr_interrupted).
  pause(workspaceName: string, ticket: string): Promise<{ state: JobState; branch: string; step: PauseStep | null }> {
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      const ports = { store: this.#store, locks: this.#locks, settings: this.#settings };
      const found = await this.#store.job(workspaceName, ticket);
      const preparing = found.state === 'preparing_mr';
      if (preparing && !(await workflowReplay(ports, found))) {
        throw new FactoryError('invalid_state', 'The job is preparing the MR (the MR text, the commit and the rebase); it cannot be paused now. Wait until it waits for you, or abort it.');
      }
      if (!preparing && !(PAUSABLE_STATES as readonly JobState[]).includes(found.state)) {
        throw new FactoryError('invalid_state', `sf pause needs working or awaiting_review; the job is ${found.state}.`);
      }
      await this.endSession(workspaceName, ticket);
      // The job as its runner left it; a decision it staged after the check above holds it instead.
      const job = await this.#store.job(workspaceName, ticket);
      await refuseStagedMeanwhile(ports, job);
      if (job.state === 'preparing_mr' && !(await workflowReplay(ports, job))) {
        // from: preparing_mr (the guard above)
        const next = await this.#store.transition(job, 'needs_human', 'pause', cutPreparation(job, 'mr_interrupted'));
        return { state: next.state, branch: next.branch, step: null };
      }
      if (job.state !== 'working' && job.state !== 'awaiting_review' && job.state !== 'preparing_mr') {
        return { state: job.state, branch: job.branch, step: null };
      }
      const from = job.state;
      const iteration = from === 'working' ? job.iteration + 1 : job.iteration;
      if (job.worktree !== null && (await exists(job.worktree))) {
        await this.clean(job, iteration, job.worktree);
      }
      const step = from === 'preparing_mr' ? null : await this.#interruptedStep(job);
      let paused: Job = { ...job, paused: { from, step, at: now() } };
      if (step === 'simplify') {
        // The pass runs again on Resume: its one run per job was not used up.
        const { simplify_iteration: _started, ...rest } = paused;
        paused = rest;
      }
      if (step !== null) {
        await this.#store.jobs.appendEvent(workspaceName, ticket, { ts: now(), iteration, type: 'interrupted', step, ...(REVIEWERS[step] !== undefined ? { reviewer: REVIEWERS[step] } : {}) });
      }
      // from: working, awaiting_review, preparing_mr (the guard above)
      const next = await this.#store.transition(paused, 'paused', 'pause');
      return { state: next.state, branch: next.branch, step };
    });
  }

  // A session of the job hit the plan's usage limit: the job parks in waiting_limit, as a
  // pause would leave it (paused: from working for the turn, awaiting_review for a round, preparing_mr
  // for MR preparation's cut turn, a classic one's with its replay inputs options.mr; the interrupted event on
  // the turn's iteration, else the job's, so the step is due again on Resume; a simplification pass not
  // used up), with the limit: its provider and when the run queue goes on (the parsed reset, else
  // paused.at + 30 minutes). Nothing of the round is recorded as a verdict. Only under the lock, in the runner.
  // options.at and options.result: the Implementer turn's settlement already resolved the limit
  // (resolveParkLimit) at its time at, and recorded result (job-relative), named in the decision row.
  // options.evidence: a review round's capture (execution/review-round.ts), given the resolved limit
  // before the interrupted event; the note it returns goes on the park's decision row.
  async park(job: Job, step: PauseStep, limit: UsageLimit, options: { at?: string; result?: string; evidence?: ParkEvidence; mr?: NonNullable<Job['paused']>['mr'] } = {}): Promise<void> {
    const from = job.state === 'working' || job.state === 'preparing_mr' ? job.state : 'awaiting_review' as const;
    const iteration = from === 'working' ? job.iteration + 1 : job.iteration;
    const at = options.at ?? now();
    const resolved: ResolvedLimit = resolveParkLimit(limit, at);
    // The pass runs again on Resume: its one run per job was not used up.
    const { simplify_iteration: _started, ...withoutPass } = job;
    const parked: Job = { ...(step === 'simplify' ? withoutPass : job), paused: { from, step, at, ...(options.mr !== undefined ? { mr: options.mr } : {}) }, limit: { ...resolved } };
    const evidence = await options.evidence?.({ ...resolved });
    const results = [...(options.result === undefined ? [] : [options.result]), ...(evidence?.results ?? [])];
    const note = evidence === undefined && results.length === 0 ? undefined : { ...evidence, ...(results.length > 0 ? { results } : {}) };
    await this.#store.jobs.appendEvent(job.workspace, job.ticket, { ts: at, iteration, type: 'interrupted', step, ...(REVIEWERS[step] !== undefined ? { reviewer: REVIEWERS[step] } : {}) });
    // from: working (#idle), awaiting_review (#reviewed, #gated, #simplifyEnded: current), preparing_mr (mr-limit.ts: the job admitted)
    await this.#store.transition(parked, 'waiting_limit', 'park', undefined, undefined, note);
  }

  // The run queue's step for a parked job whose limit reset, in sf serve. The job is read
  // again under the lock: one no longer parked since the queue saw it (parkedAt: its paused.at;
  // aborted, reset, restarted, resumed by hand, parked again) or already handled is skipped. resume:
  // the job is resumed as sf resume does it, without a message (its runner's reply awaited outside the
  // lock; a resume that fails hands the job to the user with that error: failed); otherwise the
  // reset is only marked (reset_seen, notified_at) and the job waits for the user (waiting).
  async limitReset(workspaceName: string, ticket: string, parkedAt: string, resume: boolean): Promise<'resumed' | 'waiting' | 'failed' | 'skipped'> {
    // A resume that fails, queued or in the runner: the job, still parked as the queue saw it, goes
    // to the user with the error. Only under the lock.
    const fail = async (error: unknown): Promise<'failed'> => {
      const failure = error instanceof FactoryError ? { code: error.code, message: error.message } : { code: 'resume_failed', message: `The resume after the usage limit failed: ${(error as Error).message}`.slice(0, 1000) };
      const job = await this.#store.jobs.read(workspaceName, ticket);
      if (job?.state === 'waiting_limit' && job.paused?.at === parkedAt) {
        // from: waiting_limit (the guard above)
        await this.#store.transition(job, 'needs_human', 'limit_reset', failure);
      }
      return 'failed';
    };
    let workflow = false;
    const queued = await this.#locks.locked(async (): Promise<string | 'waiting' | 'skipped' | 'failed'> => {
      const job = await this.#store.jobs.read(workspaceName, ticket);
      if (job === undefined || job.state !== 'waiting_limit' || job.limit === undefined || job.limit.reset_seen === true || job.paused?.at !== parkedAt) {
        return 'skipped';
      }
      // A workflow job's reset is its runner's (limit_reset): the reply is the outcome.
      workflow = runEngine(this.#settings.engine ?? jobEngine, job) === 'workflow';
      if (workflow) {
        return this.#runner.serveRunners().queue(workspaceName, ticket, { kind: 'limit_reset', parkedAt, resume }).catch(fail);
      }
      if (!resume) {
        await this.#store.jobs.write({ ...job, limit: { ...job.limit, reset_seen: true, notified_at: now() } });
        return 'waiting';
      }
      try {
        return await this.#runner.serveRunners().queue(workspaceName, ticket, { kind: 'resume', message: '' });
      } catch (error) {
        return fail(error);
      }
    });
    if (queued === 'waiting' || queued === 'skipped' || queued === 'failed') return queued;
    try {
      const reply = await this.#runner.serveRunners().reply(workspaceName, ticket, queued);
      return workflow ? reply as 'resumed' | 'waiting' | 'failed' | 'skipped' : 'resumed';
    } catch (error) {
      return this.#locks.locked(() => fail(error));
    }
  }

  // What a job in working or awaiting_review was doing: the turn, or the review round that runs or
  // is due on its last iteration (review while the Claude review has no stored verdict, else gate
  // while the gate of a joint round has none, then the simplification pass once started); null
  // when none was (awaiting review with the review off). Without the Claude review the gate is the
  // review: due while its gate.json is missing.
  async #interruptedStep(job: Job): Promise<PauseStep | null> {
    const { workspace, ticket, iteration } = job;
    if (job.state === 'working') return 'turn';
    if (iteration === 0) return null;
    const gate = await this.#store.jobs.readGate(workspace, ticket, iteration);
    if (!claudeReviews(job)) {
      if (gate === undefined) {
        return this.#settings.config.review ? 'gate' : null;
      }
    } else {
      const review = await this.#store.jobs.readReview(workspace, ticket, iteration);
      // A stored failure counts as none: in a joint round the gate may still run.
      if (review === undefined || !('verdict' in review)) {
        return this.#settings.config.review ? 'review' : null;
      }
      // A gate the iteration's gate level skipped counts as absent, as with the gate off.
      if (gate === undefined && this.#settings.config.gate.on && !(await gateSkipped(this.#store.jobs, job))) {
        return 'gate';
      }
      if (actedVerdict(withoutDropped(review)) !== 'clean') {
        return null;
      }
    }
    if (gate !== undefined && (!('verdict' in gate) || actedVerdict(withoutDropped(gate)) !== 'clean')) {
      return null;
    }
    return job.simplify_iteration === iteration && (await this.#store.jobs.readSimplify(workspace, ticket, iteration)) === undefined ? 'simplify' : null;
  }

  // sf resume: the paused job goes on where it stopped. A turn: the same Implementer session
  // goes on with the message, or "Continue where you stopped."; a review round: it runs again on the
  // same iteration (no message: sf say sends one after). When the Task file changed since the
  // Implementer was last given it, the new one is copied into the worktree (the reviewers read it
  // there), its sha256 recorded, and the turn's message carries its diff. An MR preparation goes on at
  // its cut step, without a message and with the Task file it had; on the workflow engine it is refused, and
  // nothing changes, while the worktree is not one it may go on in (checkMrWorktree). A start by hand: the run queue's
  // limit does not apply.
  async resumePaused(workspaceName: string, ticket: string, message = ''): Promise<Resumed> {
    const id = await lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      const job = await this.#store.job(workspaceName, ticket);
      const request = { kind: 'resume' as const, message };
      this.#check(job, request);
      return this.#runner.serveRunners().queue(workspaceName, ticket, request);
    });
    return this.#runner.serveRunners().reply(workspaceName, ticket, id) as Promise<Resumed>;
  }

  // sf resume needs a paused job, or one parked on a usage limit (resumed now, before the
  // reset); a message only when a turn was paused, and then plain text (never for an MR
  // preparation). From waiting_limit the job already holds its slot.
  #checkResume(job: Job, message: string): void {
    if (!RESUMABLE_STATES.includes(job.state)) {
      throw new FactoryError('invalid_state', `sf resume needs paused or waiting_limit; the job is ${job.state}.`);
    }
    if (message.includes('\0')) throw new FactoryError('invalid_content', 'The message must be text.');
    if (message.trim() !== '' && job.paused?.from !== 'working') {
      throw new FactoryError('invalid_content', job.paused?.from === 'preparing_mr' ? 'MR preparation resumes without a message. Run sf resume without a message.'
        : `The job was paused ${job.paused?.step != null ? `during the ${job.paused.step}, which runs again` : 'awaiting review'} on Resume; Resume takes no message then. Resume without one, then send it with sf say.`);
    }
  }

  // The Resume in the runner.
  #resumePaused(workspaceName: string, ticket: string, message: string): Promise<Resumed> {
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      const job = await this.#store.job(workspaceName, ticket);
      this.#checkResume(job, message);
      if (job.worktree === null || !(await exists(job.worktree))) {
        throw new FactoryError('worktree_missing', `The worktree of ${workspaceName}/${ticket} is missing; sf restart the ticket.`);
      }
      const workspace = await this.#settings.resolve(workspaceName);
      const pause = job.paused ?? { from: 'working' as const, step: 'turn' as const };
      // A paused or parked MR preparation goes on with its Task copies, recorded sha256 and images: a change is only reported (applied: false).
      const mr = job.paused?.from === 'preparing_mr' ? job.paused : undefined;
      // On the workflow engine the worktree is checked before anything is written: a refusal is the reply, the job left paused or
      // parked (a classic park's replay checks it itself, and stops the job).
      const recovers = mr !== undefined && runEngine(this.#settings.engine ?? jobEngine, job) === 'workflow';
      await (recovers ? checkMrWorktree(this.#locks, workspace.workCheckout, job) : undefined);
      // The images the Task file refers to now, from the folder: an image changed while
      // paused is found even when the text did not change; one that cannot be used refuses the
      // Resume before anything changes (the job stays paused).
      const images = mr !== undefined ? [] : await resolveTaskImages(workspace.workCheckout, ticket, await readTask(workspace, ticket));
      const before: JobAttachment[] = job.attachments ?? [];
      const records = images.map(jobAttachment);
      const imagesChanged = mr !== undefined || sameImages(before, records) ? undefined : changedImages(before, records);
      const change = await this.taskChange(workspace, job);
      if (change !== undefined) {
        await this.#store.jobs.appendEvent(workspaceName, ticket, { ts: now(), iteration: job.iteration, type: 'task_changed', from: job.task_sha256 ?? null, to: change.sha256, ...(mr !== undefined ? { applied: false as const } : {}) });
      }
      let current = job;
      if (imagesChanged !== undefined) {
        current = await this.#peers.start.storeImages(job, images);
      }
      let next: Job;
      if (pause.from === 'working') {
        // from: paused, waiting_limit (#checkResume)
        next = await this.#store.transition(await this.#peers.start.syncTask(workspace, current), 'working', 'resume');
        const first = await this.resumePrompt(next, message);
        // Only the order changed: every image is named.
        const names = imagesChanged === undefined ? [] : imagesChanged.length > 0 ? imagesChanged : records.map((image) => image.name);
        const text = names.length > 0 ? `${this.#peers.turns.withChange(first, ticket, change)}\n\n${imagesChangedNote(names)}` : this.#peers.turns.withChange(first, ticket, change);
        // A new Implementer session has not seen the images: its first prompt carries their blocks.
        const blocks = next.session_id === null ? this.#peers.reviews.imageRefs(next, (await this.#store.jobs.readTaskCopy(workspaceName, ticket)) ?? '') : [];
        // With the user's message it is theirs, recorded as said (a new session's blocks come before it); without one, the
        // factory's "Continue where you stopped." (or first prompt).
        const by = message.trim() !== '' ? 'user' : 'factory';
        this.#peers.turns.session(next, workspace).send(factoryPrompt(text, ticket, next.iteration + 1, this.#peers.turns.imagesLine(next), next.base_commit, workspace.testCommand !== undefined), DENIED_TOOLS, blocks, by, by === 'user' ? message : undefined);
        if (by === 'user') await recordSay(this.#store.jobs, workspaceName, ticket, next.iteration);
      } else if (mr !== undefined) {
        // from: paused, waiting_limit (#checkResume; a pause or a park of preparing_mr). One on the workflow engine is
        // replayed by its recovery once this lock is let go (WorkflowDispatch.apply, WorkflowRecovery.limitReset), and a paused one has no inputs to replay here; a classic park's reply is the job as the replay here left it.
        const preparing = await this.#store.transition(job, 'preparing_mr', 'resume');
        next = recovers || job.state === 'paused' ? preparing : await this.#peers.mr.replayParkedMr(preparing, mr);
      } else {
        // The reviewers read the new Task file (copyTask writes it into the worktree and as their copy,
        // review-task.md) and its sha256 is recorded; task.md keeps what the Implementer was last given,
        // so its next prompt (a Fix section, sf say) carries the diff. They get the job's images as they are now.
        const content = await this.#peers.start.copyTask(workspace, current);
        // from: paused, waiting_limit (#checkResume)
        next = await this.#store.transition(content === undefined ? current : await this.#peers.start.recordTask(current, content), 'awaiting_review', 'resume');
        await this.#pickUp(next);
      }
      return { state: next.state, iteration: next.iteration, step: pause.step, task_changed: change !== undefined };
    });
  }

  // The first prompt of a Resume from working: the message, else "Continue where you stopped.", or the
  // merge conflict turn's prompt whole while that turn is the one cut off (mergeConflictTurn). A
  // Resume that opens a new Implementer session (no session_id yet) gives the job's
  // <recurring_findings> block first, and at iteration 0 its <task_check_notes> block after it; at
  // iteration 0 without a message, the job's first prompt (no kept files named). Also the workflow replay's turn sent again (execution.ts's resend). A new session working on a cut or omitted Fix gets its <fix_section> block next (pendingFixBlock).
  async resumePrompt(job: Job, message: string): Promise<string> {
    const text = message.trim() !== '' ? message : (await mergeConflictTurn(job)) ?? 'Continue where you stopped.';
    if (job.session_id !== null) {
      return text;
    }
    const dir = this.#store.jobs.dir(job.workspace, job.ticket);
    const [findings, notes] = await Promise.all([readJobFindings(dir), job.iteration === 0 ? readCheckNotes(dir) : '']);
    if (message.trim() === '' && job.iteration === 0) {
      const skills = (await (await import('../workflow-skills.js')).pinBearing(dir)) ? [] : turnSkills(await jobSkills(this.#settings.config.stateDir, this.#store.jobs.eventsPath(job.workspace, job.ticket)), 'implement');
      return firstPrompt(job.ticket, [], skills, findings, undefined, notes); // a pin-bearing job's: no recorded skill, no /implement
    }
    const block = job.state === 'working' ? await pendingFixBlock(this.#store.jobs, job) : undefined;
    return [...sessionBlocks(findings, notes), ...(block === undefined || block === text ? [] : [block]), text].join('\n\n');
  }

  // Whether the ticket's Task file changed since the Implementer was last given it (the job's copy, else the worktree's), and its diff; undefined when it did not, or when nothing tells.
  async taskChange(workspace: Workspace, job: Job): Promise<{ diff: string | undefined; sha256: string } | undefined> {
    const current = await readTask(workspace, job.ticket);
    const sha256 = taskSha256(current);
    const before = (await this.#store.jobs.readTaskCopy(job.workspace, job.ticket))
      ?? (job.worktree !== null ? await readFile(join(job.worktree, TASK_DIR, `${job.ticket}.md`), 'utf8').catch(() => undefined) : undefined);
    if (before === undefined) {
      return job.task_sha256 !== undefined && job.task_sha256 !== sha256 ? { diff: undefined, sha256 } : undefined;
    }
    return before === current ? undefined : { diff: await taskDiff(job.ticket, before, current), sha256 };
  }

  // Stops the job's runner, which ends its session and cancels its review, whose outcome is then never applied.
  // An MR text send not settled yet ends first, as a human stop. Only under the lock.
  async endSession(workspace: string, ticket: string): Promise<void> {
    const key = `${workspace}/${ticket}`;
    await this.#peers.mr.cancelMrText(workspace, ticket).catch((error: unknown) => console.error(error));
    this.#cancelReview(key);
    // The paired screenshots' advisory judgement records nothing after it (abort, Restart, reset).
    this.#peers.mr.judgements.cancelJudgement(workspace, ticket);
    const live = this.#sessions.live.get(key);
    this.#sessions.live.delete(key);
    await live?.session.close();
    await this.#runner.runners?.stop(workspace, ticket);
    // The Bash sandboxes the session's Claude Code left (those under the worktree root or state directory; never throws), before the
    // config lock check below, as one of them may still hold the lock open.
    await reapOrphanedSandboxes(factoryRoots(this.#settings.config));
    // The session stopped without an idle outcome (abort, pause, restart, reset): the sandbox's
    // leftover config lock goes as after a turn's end, unless another job runs.
    const job = await this.#store.jobs.read(workspace, ticket).catch(() => undefined);
    if (job !== undefined) {
      // A turn the ended runner never settled (killed): recorded as interrupted.
      await recoverInterrupted(this.#store.jobs.dir(workspace, ticket), job, job.created_at);
      await this.#sessions.afterSession(job, job.state === 'working' || job.state === 'preparing_mr' ? job.iteration + 1 : job.iteration);
    }
  }

  // The worktree and the branch go; the checkout is not touched.
  async #discard(checkout: string, job: Job, worktree: string | null): Promise<{ code: string; message: string } | undefined> {
    const removed = worktree === null ? undefined : await removeWorktree(checkout, worktree);
    if (removed !== undefined) {
      return { code: 'discard_failed', message: `${removed} The worktree needs a look.` };
    }
    const deleted = await deleteBranch(checkout, job.branch);
    if (deleted !== undefined) {
      return { code: 'discard_failed', message: `${deleted} The checkout needs a look.` };
    }
    return undefined;
  }

  // The escape hatch: in any state, ends the session, removes the worktree and archives the job; the
  // branch is not touched. A job whose workspace is no longer registered (or whose checkout is gone) is
  // still archived: only the Git clean-up of the checkout is skipped, and the result says so.
  reset(workspaceName: string, ticket: string): Promise<Retired> {
    return this.#locks.locked(async () => {
      const job = await this.#store.job(workspaceName, ticket);
      checkNotInCheckout(job);
      return this.#retire(job);
    });
  }

  // The Archive of a Done card or job page, of Merged — archive and of the pass of merged jobs: reset, for a finished job
  // only. With an active Task file, Setup's ticket archive checks it again and moves the file too in its
  // own lock acquisition; else the state is checked and the job retired in one, so a newer job is refused. landingId: the landing's own (#retire).
  async archiveFinished(workspaceName: string, ticket: string, landingId?: string): Promise<Retired> {
    const job = await this.#locks.locked(() => this.#finishedJob(workspaceName, ticket, 'invalid_state'));
    return (await archiveWithTask(this.#settings, job, landingId)) ?? this.#locks.locked(async () => this.#retire(await this.#finishedJob(workspaceName, ticket, 'invalid_state'), landingId));
  }

  // sf serve's pass of merged jobs and Merged — archive (MergedPass, archive.ts): the jobs found merged, or the user's, marked and archived.
  archiveMergedJobs(): Promise<Job[]> {
    return this.#mergedPass.run();
  }
  markMerged(workspaceName: string, ticket: string): Promise<Retired & { state: JobState }> {
    return this.#mergedPass.markMerged(workspaceName, ticket);
  }
  // The drain of the MR findings records: the one under way, else a new one; never rejects.
  drainFindings(): Promise<void> {
    return this.#findings.drain();
  }

  // The ticket's current job, refused unless it is terminal, with the code (and the message) of
  // the caller: invalid_state for the job card, job_active for a ticket action. Only under the lock.
  async #finishedJob(workspaceName: string, ticket: string, code: 'invalid_state' | 'job_active'): Promise<Job> {
    const job = await this.#store.job(workspaceName, ticket);
    if (!TERMINAL_STATES.includes(job.state)) {
      throw new FactoryError(code, code === 'invalid_state' ? `Only a finished job can be archived; the job is ${job.state}. Abort it first.`
        : `The job for ${workspaceName}/${ticket} is ${job.state}; abort it first.`);
    }
    return job;
  }

  // Ends the session, removes the worktree (best effort, logged) and archives the job directory; the branch is not touched. Only under
  // the lock, with the job read under the same acquisition; refused while the automatic landing owns the ticket, but for its own (landingId).
  async #retire(job: Job, landingId?: string): Promise<Retired> {
    await checkLandingFence(this.#settings.config.stateDir, job.workspace, job.ticket, landingId);
    const { workspace: workspaceName, ticket } = job;
    const key = `${workspaceName}/${ticket}`;
    const unregistered = (error: unknown): undefined => {
      if (error instanceof FactoryError && (error.code === 'workspace_not_found' || error.code === 'workspace_invalid')) {
        return undefined;
      }
      throw error;
    };
    const workspace: Workspace | undefined = this.#sessions.live.get(key)?.workspace ?? (await this.#settings.resolve(workspaceName).catch(unregistered));
    await this.endSession(workspaceName, ticket);
    if (workspace !== undefined) {
      const checkout = workspace.workCheckout;
      const worktree = job.worktree ?? this.#peers.handover.worktreePath(workspaceName, ticket);
      const failure = await this.#locks.gitLocked(workspaceName, () => removeWorktree(checkout, worktree));
      if (failure !== undefined) {
        console.error(`${key}: ${failure}`);
      }
    }
    const archived = await archiveWithFindings(this.#store, job);
    return { archived: `jobs/${workspaceName}/${archived}`, branch: job.branch, ...(workspace === undefined ? { checkout: 'unavailable' as const } : {}) };
  }

  // sf serve's side of a request (workflow-confirmation.ts's queueRequest); the runner checks again when it applies it.
  request(workspaceName: string, ticket: string, request: Exclude<RunnerRequest, { kind: 'turn' }>): Promise<unknown> {
    return queueRequest({ locks: this.#locks, store: this.#store, runner: this.#runner, check: (job) => this.#check(job, request) }, { workspace: workspaceName, ticket }, request);
  }

  // The state checks of a request, for the workflow's owner before a declared command (its classic guards, the stop rows' preconditions among them).
  checkRequest(job: Job, request: Exclude<RunnerRequest, { kind: 'turn' }>): void {
    this.#check(job, request);
  }

  // The state checks of a request, the same in sf serve and in the runner.
  #check(job: Job, request: Exclude<RunnerRequest, { kind: 'turn' }>): void {
    refuseDesignHold(job); // the design proof's hold: only Restart and Abort, no runner requests, go on
    switch (request.kind) {
      case 'say':
        this.#peers.turns.checkSay(job, request.message);
        break;
      case 'quick_fix':
        this.#peers.turns.checkQuickFix(job, request.message);
        break;
      case 'fix':
        this.#peers.turns.checkFix(job);
        break;
      case 'clean':
        this.#peers.mr.checkPrepareMr(job);
        break;
      case 'review':
        this.#peers.reviews.checkRetryReview(job);
        break;
      case 'retry':
        this.#peers.mr.checkRetryMr(job);
        break;
      case 'move':
        this.#peers.mr.checkMove(job);
        break;
      case 'accept':
        this.#peers.reviews.checkAcceptGate(job);
        break;
      case 'settle':
        this.#peers.reviews.checkSettle(job, request);
        break;
      case 'simplify':
        this.#peers.reviews.checkSimplify(job);
        break;
      case 'resume':
        this.#checkResume(job, request.message);
        break;
      case 'resolve_decision':
      case 'confirm_decision_batch':
        checkDecisionRequest(job, request);
        break;
      case 'recover_landing':
        this.recovery.check(job, request.landing_id);
        break;
    }
  }

  // Runner mode: applies one request of sf serve to the job.
  apply(request: RunnerRequest): Promise<unknown> {
    const { workspace, ticket } = this.#runner.runnerJob();
    switch (request.kind) {
      case 'turn':
        return this.#locks.locked(async () => {
          const job = await this.#store.job(workspace, ticket);
          if (job.state !== 'working') {
            throw new FactoryError('invalid_state', `The first turn needs working; the job is ${job.state}.`);
          }
          this.#peers.turns.session(job, await this.#settings.resolve(workspace)).send(request.prompt, DENIED_TOOLS, request.images);
          return {};
        });
      case 'say':
        return this.#peers.turns.sayInRunner(workspace, ticket, request.message, request.reopens);
      case 'quick_fix':
        return this.#peers.turns.quickFixInRunner(workspace, ticket, request.message);
      case 'fix':
        return lockedJob(this.#locks, { workspace, ticket }, async () => this.#peers.turns.fix(await this.#store.job(workspace, ticket), request.content, {}, { by: { command: 'fix', actor: 'unknown' } }));
      case 'clean':
        return lockedJob(this.#locks, { workspace, ticket }, async () => this.#peers.mr.prepareMr(await this.#store.job(workspace, ticket), request.sensitive, { note: { by: { command: 'mark_clean', actor: 'unknown' } } }));
      case 'review':
        return this.#peers.reviews.retryReviewInRunner(workspace, ticket);
      case 'retry':
        return this.#peers.mr.retryMrInRunner(workspace, ticket);
      case 'move':
        return this.#peers.mr.moveInRunner(workspace, ticket);
      case 'accept':
        return this.#peers.reviews.acceptGateInRunner(workspace, ticket);
      case 'settle':
        return this.#peers.reviews.settleInRunner(workspace, ticket, request);
      case 'simplify':
        return this.#peers.reviews.applySimplify(workspace, ticket);
      case 'resume':
        return this.#resumePaused(workspace, ticket, request.message);
      case 'limit_reset':
        throw new FactoryError('invalid_state', 'A classic job parked on a usage limit is resumed, not reset by its runner.');
      case 'resolve_decision':
      case 'confirm_decision_batch':
        throw classicDecision(request);
      case 'recover_landing':
        return this.recovery.recoverInRunner(workspace, ticket, request);
    }
  }

  // Runner mode: what the job was doing when its last runner ended. A job awaiting review gets the
  // reviewers of its round without a stored verdict (src/round.ts), or, with every verdict stored,
  // the round's outcome: the next Fix section, a stop, or its simplification pass or MR preparation.
  resume(): Promise<void> {
    const { workspace, ticket } = this.#runner.runnerJob();
    return this.#locks.locked(async () => {
      const job = await this.#store.jobs.read(workspace, ticket);
      if (job !== undefined) {
        await this.#pickUp(job);
      }
    });
  }

  // The review round a job awaiting review has to run or apply (startReview: only the reviewers
  // without a stored verdict run), unless one runs already. Only under the lock.
  async #pickUp(job: Job): Promise<void> {
    if (!this.#sessions.reviews.has(`${job.workspace}/${job.ticket}`) && (await this.#peers.start.resumable(job))) {
      await this.#peers.reviews.startReview(job);
    }
  }

  // Runner mode, on SIGTERM (abort, reset): the turn, the review, the gate, a run of the test
  // command and the last review end and their outcome is never applied; a screenshot judgement is
  // cancelled. Resolves once the last reviews' sessions have written their results (before a reset
  // archives the job's directory), the judgements have removed their copies and scratch, and the
  // state change in progress, if any, is written.
  async stop(): Promise<void> {
    this.#stop.setStopping();
    for (const key of [...this.#sessions.reviews.keys()]) {
      this.#cancelReview(key);
    }
    this.#peers.mr.judgements.cancelJudgements();
    const lastReviews = this.#peers.reviews.stopLastReviews();
    // The MR text sends not settled yet end as human stops, under the lock, before their sessions
    // retire (an idle already queued on the lock settles its own first; each settles once).
    await this.#locks.locked(async () => {
      // Each live session's key is "<workspace>/<ticket>"; a workspace name has no "/".
      for (const key of [...this.#sessions.live.keys()]) {
        const slash = key.indexOf('/');
        await this.#peers.mr.cancelMrText(key.slice(0, slash), key.slice(slash + 1)).catch((error: unknown) => console.error(error));
      }
    });
    const sessions = [...this.#sessions.live.values()].map((live) => live.session);
    this.#sessions.live.clear();
    await Promise.all(sessions.map((session) => session.close()));
    await reapOrphanedSandboxes(factoryRoots(this.#settings.config)); // the orphaned Bash sandboxes of the factory's sessions; never throws
    // Outside the lock: the results are written under it; the cancelled screenshot judgements' copies and scratch removed.
    await lastReviews;
    await this.#peers.mr.judgements.drainJudgements();
    await this.#locks.locked(async () => undefined);
  }
}
