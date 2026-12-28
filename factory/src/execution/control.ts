// Job controls shared by sf serve and its runners, which can publish state in separate processes.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { changedImages, type ImageRef, jobAttachment, type JobAttachment, type ResolvedImage, resolveTaskImages, sameImages } from '../attachments.js';
import type { DecisionNote } from '../decision-records.js';
import { FactoryError } from '../errors.js';
import { GATE_REVIEWER } from '../gate.js';
import { recoverInterrupted } from '../implementer-results.js';
import { claudeReviews, type Job, type JobState, madeWorktree, now, oldRun, PAUSABLE_STATES, type PauseStep, RESUMABLE_STATES, TERMINAL_STATES } from '../jobs.js';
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
import { atCommandStop, commandStop, factoryRetryRefused, mayRunAgain, OWN_COMMAND_UNKNOWN } from './own-command.js';
import { atJudgement, judgeRetryRefused } from '../own-step-result.js';
import { exists, type FixOptions, gateSkipped } from './shared.js';
import { classicRunGone, refuseOldRun } from './workflow-dispatch.js';
import { validateRecovery, workflowReplay } from './workflow-dispatch-recovery.js';
import { answerUnsaved, atEarlyOwnStep, checkStepRequest, checkStepWorktree, type StepAnswer, stepAnswer, WORKFLOW_QUESTION, workflowOver } from './workflow-step-control.js';
import { refuseStagedMeanwhile } from './workflow-decisions.js';
import { checkMrWorktree } from './mr-limit.js';
import { refuseDesignHold } from './workflow-design-proof.js';
import { checkDecisionRequest, classicDecision, queueRequest } from './workflow-confirmation.js';
import { recordSay } from '../user-actions.js';
import { checkLandingFence, type LandingRecovery, landingRecovery } from './auto-land-recovery.js';
import { abortJob, type Aborted } from './abort-job.js';

export type ParkEvidence = (limit: ResolvedLimit) => Promise<DecisionNote | undefined>;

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
}

// The stop of a command at which a Retry was asked for, and whether the factory gave the Retry by
// itself, in the queued request.
interface AskedAt { asked_at?: string | undefined; by_factory?: true }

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
  startReview(job: Job, answer?: StepAnswer): Promise<void>;
  stopLastReviews(): Promise<void>;
}

export interface ControlStart {
  copyTask(workspace: Workspace, job: Job): Promise<string | undefined>;
  recordTask(job: Job, content: string): Promise<Job>;
  removePlaceholders(cwd: string): Promise<string[]>;
  resumable(job: Job): Promise<boolean>;
  storeImages(job: Job, images: ResolvedImage[], toWorktree?: boolean): Promise<Job>;
  syncTask(workspace: Workspace, job: Job, text?: string, toWorktree?: boolean): Promise<Job>;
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
  readonly #peers: ControlPeers;
  readonly #mergedPass = new MergedPass(() => ({ store: this.#store, locks: this.#locks, settings: this.#settings,
    archive: (w, t) => this.archiveFinished(w, t), markHandedDone: (w, t, silent, still) => this.#peers.handover.markHandedDone(w, t, silent, still),
    takeback: (w, t, silent, still) => this.#peers.handover.takeback(w, t, silent, still), move: (w, t) => this.request(w, t, { kind: 'move' }), drainFindings: () => void this.drainFindings() }));
  readonly #findings = new MrFindings(() => ({ jobs: this.#store.jobs, resolve: this.#settings.resolve, forge: this.#settings.config.forge }));
  readonly recovery: LandingRecovery;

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

  // Share the job lock with Start. Close the scope when work settles so it cannot retire a
  // replacement job. Wait under the lock for every started retirement, even if unawaited.
  // Report retirement failures unless the work itself failed.
  exclusive<T>(work: (scope: ExclusiveScope) => Promise<T>): Promise<T> {
    return this.#locks.locked(async () => {
      let open = true;
      // Handle failures immediately so an unawaited retirement cannot cause an unhandled rejection.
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

  // Cleanup failures are only logged, so the job can proceed.
  async clean(job: Job, iteration: number, cwd: string): Promise<void> {
    try {
      await this.#logPlaceholders(job, iteration, await this.#peers.start.removePlaceholders(cwd));
    } catch (error) {
      console.error(error);
    }
  }

  // Drop the review handle so a cancelled result cannot be applied.
  #cancelReview(key: string): void {
    this.#sessions.reviews.get(key)?.controller.abort();
    this.#sessions.reviews.delete(key);
  }

  // Abort answers a failed hook's pending request with the user's Stop.
  abort(workspaceName: string, ticket: string, discard: boolean): Promise<Aborted> {
    return abortJob({
      locks: this.#locks, store: this.#store, settings: this.#settings, settled: (workspace, name) => this.#peers.mr.settled(workspace, name), leaveCheckout: (job, workspace) => this.#peers.handover.leaveCheckout(job, workspace, false),
      endSession: (workspace, name) => this.endSession(workspace, name), clean: (job, iteration, cwd) => this.clean(job, iteration, cwd), discard: (checkout, job, worktree) => this.#discard(checkout, job, worktree),
    }, workspaceName, ticket, discard);
  }

  // Pause MR preparation only when its workflow can replay. If replay becomes unavailable
  // as the runner stops, hand the job to the user with mr_interrupted.
  // If the runner finishes the step during shutdown, honor the state it published.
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
      // Read again after the runner stops. A decision staged during shutdown wins over Pause.
      const job = await this.#store.job(workspaceName, ticket);
      await refuseStagedMeanwhile(ports, job);
      if (job.state === 'preparing_mr' && !(await workflowReplay(ports, job))) {
        const next = await this.#store.transition(job, 'needs_human', 'pause', cutPreparation(job, 'mr_interrupted'));
        return { state: next.state, branch: next.branch, step: null };
      }
      if (job.state !== 'working' && job.state !== 'running_step' && job.state !== 'awaiting_review' && job.state !== 'preparing_mr') {
        return { state: job.state, branch: job.branch, step: null };
      }
      const from = job.state;
      const iteration = from === 'working' ? job.iteration + 1 : job.iteration;
      if (from === 'running_step') {
        await this.#store.jobs.endTornEvent(workspaceName, ticket); // The runner may have died in the write of a step's event.
      }
      if (job.worktree !== null && (await exists(job.worktree))) {
        await this.clean(job, iteration, job.worktree);
      }
      const step = from === 'preparing_mr' ? null : await this.#interruptedStep(job);
      let paused: Job = { ...job, paused: { from, step, at: now() } };
      if (step === 'simplify') {
        // An interrupted pass does not use up the job's one simplification run.
        const { simplify_iteration: _started, ...rest } = paused;
        paused = rest;
      }
      if (step !== null) {
        await this.#store.jobs.appendEvent(workspaceName, ticket, { ts: now(), iteration, type: 'interrupted', step, ...(REVIEWERS[step] !== undefined ? { reviewer: REVIEWERS[step] } : {}) });
      }
      const next = await this.#store.transition(paused, 'paused', 'pause');
      return { state: next.state, branch: next.branch, step };
    });
  }

  // Call under the runner lock. Use the turn result's time so the recorded reset times agree.
  // Capture review evidence before logging the interruption. The park decision cites that
  // evidence and any job-relative turn result. The interruption records no verdict.
  async park(job: Job, step: PauseStep, limit: UsageLimit, options: { at?: string; result?: string; evidence?: ParkEvidence } = {}): Promise<void> {
    const from = job.state === 'working' || job.state === 'running_step' || job.state === 'preparing_mr' ? job.state : 'awaiting_review' as const;
    const iteration = from === 'working' ? job.iteration + 1 : job.iteration;
    const at = options.at ?? now();
    const resolved: ResolvedLimit = resolveParkLimit(limit, at);
    // An interrupted pass does not use up the job's one simplification run.
    const { simplify_iteration: _started, ...withoutPass } = job;
    const parked: Job = { ...(step === 'simplify' ? withoutPass : job), paused: { from, step, at }, limit: { ...resolved } };
    const evidence = await options.evidence?.({ ...resolved });
    const results = [...(options.result === undefined ? [] : [options.result]), ...(evidence?.results ?? [])];
    const note = evidence === undefined && results.length === 0 ? undefined : { ...evidence, ...(results.length > 0 ? { results } : {}) };
    await this.#store.jobs.appendEvent(job.workspace, job.ticket, { ts: at, iteration, type: 'interrupted', step, ...(REVIEWERS[step] !== undefined ? { reviewer: REVIEWERS[step] } : {}) });
    await this.#store.transition(parked, 'waiting_limit', 'park', undefined, undefined, note);
  }

  // Match paused.at so this reset cannot wake a job that hit another usage limit.
  // Wait for the reply outside the lock. Send old runs to needs_human without a runner.
  async limitReset(workspaceName: string, ticket: string, parkedAt: string, resume: boolean): Promise<'resumed' | 'waiting' | 'failed' | 'skipped'> {
    // Under the lock, stop the job only if it is still in waiting_limit with the same paused.at.
    const fail = async (error: unknown): Promise<'failed'> => {
      const failure = error instanceof FactoryError ? { code: error.code, message: error.message } : { code: 'resume_failed', message: `The resume after the usage limit failed: ${(error as Error).message}`.slice(0, 1000) };
      const job = await this.#store.jobs.read(workspaceName, ticket);
      if (job?.state === 'waiting_limit' && job.paused?.at === parkedAt) {
        await this.#store.transition(job, 'needs_human', 'limit_reset', failure);
      }
      return 'failed';
    };
    const queued = await this.#locks.locked(async (): Promise<string | 'skipped' | 'failed'> => {
      const job = await this.#store.jobs.read(workspaceName, ticket);
      if (job === undefined || job.state !== 'waiting_limit' || job.limit === undefined || job.limit.reset_seen === true || job.paused?.at !== parkedAt) {
        return 'skipped';
      }
      return oldRun(job) ? fail(classicRunGone(job))
        : this.#runner.serveRunners().queue(workspaceName, ticket, { kind: 'limit_reset', parkedAt, resume }).catch(fail);
    });
    if (queued === 'skipped' || queued === 'failed') return queued;
    try {
      return await this.#runner.serveRunners().reply(workspaceName, ticket, queued) as 'resumed' | 'waiting' | 'failed' | 'skipped';
    } catch (error) {
      return this.#locks.locked(() => fail(error));
    }
  }

  // Null means no turn or review step is due to rerun.
  async #interruptedStep(job: Job): Promise<PauseStep | null> {
    const { workspace, ticket, iteration } = job;
    if (job.state === 'working') return 'turn';
    if (job.state === 'running_step') return 'workflow_step';
    if (iteration === 0) return null;
    const gate = await this.#store.jobs.readGate(workspace, ticket, iteration);
    if (!claudeReviews(job)) {
      if (gate === undefined) {
        return this.#settings.config.review ? 'gate' : null;
      }
    } else {
      const review = await this.#store.jobs.readReview(workspace, ticket, iteration);
      if (review === undefined || !('verdict' in review)) {
        return this.#settings.config.review ? 'review' : null;
      }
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

  // A manual Resume bypasses the run queue's limit.
  // The queue already counts jobs in waiting_limit against the limit.
  async resumePaused(workspaceName: string, ticket: string, message = ''): Promise<Resumed> {
    const id = await lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      const job = await this.#store.job(workspaceName, ticket);
      const request = { kind: 'resume' as const, message };
      this.#check(job, request);
      return this.#runner.serveRunners().queue(workspaceName, ticket, request);
    });
    return this.#runner.serveRunners().reply(workspaceName, ticket, id) as Promise<Resumed>;
  }

  #checkResume(job: Job, message: string): void {
    if (!RESUMABLE_STATES.includes(job.state)) {
      throw new FactoryError('invalid_state', `sf resume needs paused or waiting_limit; the job is ${job.state}.`);
    }
    if (message.includes('\0')) throw new FactoryError('invalid_content', 'The message must be text.');
    if (message.trim() !== '' && job.paused?.from !== 'working') {
      if (job.paused?.from === 'running_step') throw new FactoryError('invalid_content', 'Resume this step without a message.');
      throw new FactoryError('invalid_content', job.paused?.from === 'preparing_mr' ? 'MR preparation resumes without a message. Run sf resume without a message.'
        : `The job was paused ${job.paused?.step != null ? `during the ${job.paused.step}, which runs again` : 'awaiting review'} on Resume; Resume takes no message then. Resume without one, then send it with sf say.`);
    }
  }

  #resumePaused(workspaceName: string, ticket: string, message: string): Promise<Resumed> {
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      const job = await this.#store.job(workspaceName, ticket);
      this.#checkResume(job, message);
      const preparing = job.paused?.from === 'preparing_mr';
      const early = job.paused?.from === 'running_step';
      // The walk can follow a saved answer to a stop or to the end at once, so answer with what it left.
      const walkOn = async (at: Job): Promise<Job> => {
        await this.#peers.reviews.startReview(await this.#store.transition(at, 'running_step', 'resume'));
        return this.#store.job(workspaceName, ticket);
      };
      if (early && (await workflowOver(this.#store.jobs, job))) {
        // Only the job's end is left. It reads neither the Task nor its images, and the worktree may be gone.
        const { state, iteration } = await walkOn(job);
        return { state, iteration, step: job.paused!.step, task_changed: false };
      }
      if (job.worktree === null || !(await exists(job.worktree))) {
        throw new FactoryError('worktree_missing', `The worktree of ${workspaceName}/${ticket} is missing; sf restart the ticket.`);
      }
      await (early ? checkStepWorktree(job, job.worktree) : undefined);
      const workspace = await this.#settings.resolve(workspaceName);
      const pause = job.paused ?? { from: 'working' as const, step: 'turn' as const };
      // MR preparation keeps its saved Task and images. Validate the worktree before any writes.
      await (preparing ? checkMrWorktree(this.#locks, workspace.workCheckout, job) : undefined);
      // Check images even if the Task text is unchanged. An unusable image blocks Resume.
      const images = preparing ?[] : await resolveTaskImages(workspace.workCheckout, ticket, await readTask(workspace, ticket));
      const before: JobAttachment[] = job.attachments ?? [];
      const records = images.map(jobAttachment);
      const imagesChanged = preparing ||sameImages(before, records) ? undefined : changedImages(before, records);
      const change = await this.taskChange(workspace, job);
      if (change !== undefined) {
        await this.#store.jobs.appendEvent(workspaceName, ticket, { ts: now(), iteration: job.iteration, type: 'task_changed', from: job.task_sha256 ?? null, to: change.sha256, ...(preparing ? { applied: false as const } : {}) });
      }
      let current = job;
      if (imagesChanged !== undefined) {
        current = await this.#peers.start.storeImages(job, images, !early);
      }
      let next: Job;
      if (pause.from === 'working') {
        next = await this.#store.transition(await this.#peers.start.syncTask(workspace, current), 'working', 'resume');
        const first = await this.resumePrompt(next, message);
        // Name every image if only their order changed.
        const names = imagesChanged === undefined ? [] : imagesChanged.length > 0 ? imagesChanged : records.map((image) => image.name);
        const text = names.length > 0 ? `${this.#peers.turns.withChange(first, ticket, change)}\n\n${imagesChangedNote(names)}` : this.#peers.turns.withChange(first, ticket, change);
        const blocks = next.session_id === null ? this.#peers.reviews.imageRefs(next, (await this.#store.jobs.readTaskCopy(workspaceName, ticket)) ?? '') : [];
        const by = message.trim() !== '' ? 'user' : 'factory';
        this.#peers.turns.session(next, workspace).send(factoryPrompt(text, ticket, next.iteration + 1, this.#peers.turns.imagesLine(next), next.base_commit, workspace.testCommand !== undefined), DENIED_TOOLS, blocks, by, by === 'user' ? message : undefined);
        if (by === 'user') await recordSay(this.#store.jobs, workspaceName, ticket, next.iteration);
      } else if (preparing) {
        // Replay starts from the workflow cursor after this lock is released.
        next = await this.#store.transition(job, 'preparing_mr', 'resume');
      } else if (early) {
        next = await walkOn(await this.#peers.start.syncTask(workspace, current, undefined, false));
      } else {
        // Refresh review-task.md but keep task.md as the Implementer's baseline for its next diff.
        const content = await this.#peers.start.copyTask(workspace, current);
        next = await this.#store.transition(content === undefined ? current : await this.#peers.start.recordTask(current, content), 'awaiting_review', 'resume');
        await this.#pickUp(next);
      }
      return { state: next.state, iteration: next.iteration, step: pause.step, task_changed: change !== undefined };
    });
  }

  // Give a fresh Implementer session the saved Fix when the Task cut it short or omitted it.
  async resumePrompt(job: Job, message: string): Promise<string> {
    const text = message.trim() !== '' ? message : (await mergeConflictTurn(job)) ?? 'Continue where you stopped.';
    if (job.session_id !== null) {
      return text;
    }
    const dir = this.#store.jobs.dir(job.workspace, job.ticket);
    const [findings, notes] = await Promise.all([readJobFindings(dir), job.iteration === 0 ? readCheckNotes(dir) : '']);
    if (message.trim() === '' && job.iteration === 0) {
      // Skip recorded turn skills and the /implement hint when the snapshot has skill pins.
      const skills = (await (await import('../workflow-skills.js')).pinBearing(dir)) ? [] : turnSkills(await jobSkills(this.#settings.config.stateDir, this.#store.jobs.eventsPath(job.workspace, job.ticket)), 'implement');
      return firstPrompt(job.ticket, [], skills, findings, undefined, notes);
    }
    const block = job.state === 'working' ? await pendingFixBlock(this.#store.jobs, job) : undefined;
    return [...sessionBlocks(findings, notes), ...(block === undefined || block === text ? [] : [block]), text].join('\n\n');
  }

  // Compare with the last Task given to the Implementer. A saved hash can prove a change
  // even without text for a diff. An undefined return can also mean no baseline was available.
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

  // Call under the lock. Record an unfinished MR text turn as stopped before closing its session.
  async endSession(workspace: string, ticket: string): Promise<void> {
    const key = `${workspace}/${ticket}`;
    await this.#peers.mr.cancelMrText(workspace, ticket).catch((error: unknown) => console.error(error));
    this.#cancelReview(key);
    // Cancel the screenshot judgement so it cannot publish an advisory verdict after shutdown.
    this.#peers.mr.judgements.cancelJudgement(workspace, ticket);
    const live = this.#sessions.live.get(key);
    this.#sessions.live.delete(key);
    await live?.session.close();
    await this.#runner.runners?.stop(workspace, ticket);
    // Reap orphaned sandboxes before clearing the Git config lock, which they may hold open.
    // Reaping logs failures and never throws.
    await reapOrphanedSandboxes(factoryRoots(this.#settings.config));
    const job = await this.#store.jobs.read(workspace, ticket).catch(() => undefined);
    if (job !== undefined) {
      // Record interruption for an unsettled turn. A saved result wins.
      await recoverInterrupted(this.#store.jobs.dir(workspace, ticket), job, job.created_at);
      await this.#sessions.afterSession(job, job.state === 'working' || job.state === 'preparing_mr' ? job.iteration + 1 : job.iteration);
    }
  }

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

  // If the workspace or checkout is unavailable, archive the job without Git cleanup.
  // Reset preserves the job's branch.
  reset(workspaceName: string, ticket: string): Promise<Retired> {
    return this.#locks.locked(async () => {
      const job = await this.#store.job(workspaceName, ticket);
      checkNotInCheckout(job);
      return this.#retire(job);
    });
  }

  // Setup checks again under its own lock before archiving the Task with the job.
  // When archiving only the job, check and retire it under the same lock to refuse an active job.
  async archiveFinished(workspaceName: string, ticket: string, landingId?: string): Promise<Retired> {
    const job = await this.#locks.locked(() => this.#finishedJob(workspaceName, ticket, 'invalid_state'));
    return (await archiveWithTask(this.#settings, job, landingId)) ?? this.#locks.locked(async () => this.#retire(await this.#finishedJob(workspaceName, ticket, 'invalid_state'), landingId));
  }

  archiveMergedJobs(): Promise<Job[]> {
    return this.#mergedPass.run();
  }
  markMerged(workspaceName: string, ticket: string): Promise<Retired & { state: JobState }> {
    return this.#mergedPass.markMerged(workspaceName, ticket);
  }
  // Reuse a drain in progress. Failures are logged and the promise resolves.
  drainFindings(): Promise<void> {
    return this.#findings.drain();
  }

  // Read and check the job under the lock.
  async #finishedJob(workspaceName: string, ticket: string, code: 'invalid_state' | 'job_active'): Promise<Job> {
    const job = await this.#store.job(workspaceName, ticket);
    if (!TERMINAL_STATES.includes(job.state)) {
      throw new FactoryError(code, code === 'invalid_state' ? `Only a finished job can be archived; the job is ${job.state}. Abort it first.`
        : `The job for ${workspaceName}/${ticket} is ${job.state}; abort it first.`);
    }
    return job;
  }

  // Read the job under the lock used to retire it. Pass the owning landing's ID to retire
  // a ticket held by automatic landing.
  // A worktree removal failure is logged and the job is archived anyway. What stands at the place
  // of a job that made no worktree is left, and so is what a completed workflow kept.
  async #retire(found: Job, landingId?: string): Promise<Retired> {
    await checkLandingFence(this.#settings.config.stateDir, found.workspace, found.ticket, landingId);
    const { workspace: workspaceName, ticket } = found;
    const key = `${workspaceName}/${ticket}`;
    const unregistered = (error: unknown): undefined => {
      if (error instanceof FactoryError && (error.code === 'workspace_not_found' || error.code === 'workspace_invalid')) {
        return undefined;
      }
      throw error;
    };
    const workspace: Workspace | undefined = this.#sessions.live.get(key)?.workspace ?? (await this.#settings.resolve(workspaceName).catch(unregistered));
    await this.endSession(workspaceName, ticket);
    // The runner may have completed the workflow while it ended.
    const job = await this.#store.job(workspaceName, ticket);
    const made = madeWorktree(job);
    const completed = job.state === 'completed';
    if (workspace !== undefined && made && !completed) {
      const checkout = workspace.workCheckout;
      const worktree = job.worktree ?? this.#peers.handover.worktreePath(workspaceName, ticket);
      const failure = await this.#locks.gitLocked(workspaceName, () => removeWorktree(checkout, worktree));
      if (failure !== undefined) {
        console.error(`${key}: ${failure}`);
      }
    }
    const archived = await archiveWithFindings(this.#store, job);
    return { archived: `jobs/${workspaceName}/${archived}`, branch: job.branch, ...(workspace === undefined ? { checkout: 'unavailable' as const } : {}), ...(made ? {} : { nothing_made: true as const }),
      ...(completed ? { completed, ...(job.completion_note !== undefined ? { completion_note: job.completion_note } : {}) } : {}) };
  }

  // byFactory marks the Retry that the factory gives by itself at a technical failure.
  async request(workspaceName: string, ticket: string, request: Exclude<RunnerRequest, { kind: 'turn' }>, byFactory = false): Promise<unknown> {
    // The lock of a request asks for a pending decision and a failed hook first. An answer's own
    // refusals come before those, so an old page hears that the job has moved on.
    await (request.kind === 'answer' ? this.#locks.locked(async () => checkStepRequest(this.#store.jobs, await this.#store.job(workspaceName, ticket), request)) : undefined);
    const queued: typeof request & AskedAt = { ...request, ...(byFactory ? { by_factory: true } : {}) };
    const check = async (job: Job): Promise<void> => {
      if (!(await checkStepRequest(this.#store.jobs, job, request))) {
        this.#check(job, request);
      } else if (request.kind === 'retry' && atCommandStop(job)) {
        if (byFactory) throw factoryRetryRefused();
        const { checkpoint } = await this.#recovery(job);
        queued.asked_at = checkpoint === undefined ? undefined : commandStop(job, checkpoint);
      }
    };
    return queueRequest({ locks: this.#locks, store: this.#store, runner: this.#runner, check }, { workspace: workspaceName, ticket }, queued);
  }

  #recovery(job: Job): ReturnType<typeof validateRecovery> {
    return validateRecovery({ store: this.#store, locks: this.#locks, settings: this.#settings }, job);
  }

  // Retry before the first change. A result whose decision led nowhere gets a new visit of its
  // step, which the checkpoint has before the job leaves its stop. Any other saved result is
  // followed, and a session without one runs again. A shell command runs again only where its own
  // two stops asked for it. An edge of the template for a command of the user is not asked.
  // An answer to a command keeps its launch mark until the step marks the answer in its place.
  // After an unhandled No the next answer opens a visit of the same question.
  #enterStep(workspace: string, ticket: string, request: Extract<RunnerRequest, { kind: 'retry' | 'answer' }> & AskedAt): Promise<{ state: JobState; iteration: number; branch: string }> {
    return lockedJob(this.#locks, { workspace, ticket }, async () => {
      const job = await this.#store.job(workspace, ticket);
      if (!(await checkStepRequest(this.#store.jobs, job, request))) {
        throw new FactoryError('invalid_state', `The job is not at a step before its first change; it is ${job.state}.`);
      }
      const { store, snapshot, checkpoint } = await this.#recovery(job);
      // A person's Retry can bring a judgement before the factory's own one gets here.
      if (request.by_factory === true && atJudgement(job, checkpoint)) throw judgeRetryRefused();
      const question = job.error?.code === WORKFLOW_QUESTION;
      const answer = request.kind === 'answer' ? stepAnswer(request, checkpoint, question) : undefined;
      const again = checkpoint !== undefined && (answer === undefined ? mayRunAgain(job, snapshot.payload.workflow, checkpoint, request.asked_at)
        : question && checkpoint.attempts[checkpoint.position.attempt ?? '']?.disposition === 'completed');
      await (!again ? undefined : store.amend((next) => {
        const { position, decisions: { last } } = next;
        if (position.attempt !== null && job.error?.code === OWN_COMMAND_UNKNOWN) {
          // Without the mark of its launch the command runs again in the same visit.
          delete next.attempts[position.attempt]?.own_launch;
          delete next.attempts[position.attempt]?.admitted_at;
          return true;
        }
        if (position.attempt === null || last?.decision.kind !== 'needs_human' || last.decision.reason.code !== 'unhandled_result' || last.decision.source.attempt !== position.attempt) return false;
        position.attempt = null;
        delete next.results[position.stepId];
        return true;
      }).catch((error: unknown) => { throw question ? (console.error(error), answerUnsaved()) : error; }));
      const next = answer === undefined ? await this.#store.transition(job, 'running_step', 'retry_step') : await this.#store.transition(job, 'running_step', 'answer_step');
      await this.#peers.reviews.startReview(next, answer);
      if (answer?.saved === false) {
        throw answerUnsaved();
      }
      const { state, iteration, branch } = await this.#store.job(workspace, ticket);
      return { state, iteration, branch };
    });
  }

  checkRequest(job: Job, request: Exclude<RunnerRequest, { kind: 'turn' }>): void {
    this.#check(job, request);
  }

  // Check again in the runner because the job can change while the request waits.
  #check(job: Job, request: Exclude<RunnerRequest, { kind: 'turn' }>): void {
    refuseOldRun(job);
    refuseDesignHold(job);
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

  async apply(request: RunnerRequest): Promise<unknown> {
    const { workspace, ticket } = this.#runner.runnerJob();
    if (request.kind === 'answer' || (request.kind === 'retry' && (await atEarlyOwnStep(this.#store.jobs, await this.#store.job(workspace, ticket))))) {
      return this.#enterStep(workspace, ticket, request);
    }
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
        throw new FactoryError('invalid_state', 'The workflow resets a usage limit, not this handler.');
      case 'resolve_decision':
      case 'confirm_decision_batch':
        throw classicDecision(request);
      case 'recover_landing':
        return this.recovery.recoverInRunner(workspace, ticket, request);
    }
  }

  // Resume uses stored review verdicts and reruns only the reviewers whose verdicts are missing.
  resume(): Promise<void> {
    const { workspace, ticket } = this.#runner.runnerJob();
    return this.#locks.locked(async () => {
      const job = await this.#store.jobs.read(workspace, ticket);
      if (job !== undefined) {
        await this.#pickUp(job);
      }
    });
  }

  // Call under the lock so the check and review start cannot interleave.
  async #pickUp(job: Job): Promise<void> {
    if (!this.#sessions.reviews.has(`${job.workspace}/${job.ticket}`) && (await this.#peers.start.resumable(job))) {
      await this.#peers.reviews.startReview(job);
    }
  }

  // Wait for last reviews and custom workflow steps to save session results before archive.
  // Wait for screenshot judgements to remove private copies and for pending state writes.
  async stop(): Promise<void> {
    this.#stop.setStopping();
    for (const key of [...this.#sessions.reviews.keys()]) {
      this.#cancelReview(key);
    }
    this.#peers.mr.judgements.cancelJudgements();
    const lastReviews = this.#peers.reviews.stopLastReviews();
    // Mark unfinished MR text turns as stopped before closing sessions. If a completion is
    // already waiting for the lock, let it record the outcome first.
    await this.#locks.locked(async () => {
      for (const key of [...this.#sessions.live.keys()]) {
        const slash = key.indexOf('/');
        await this.#peers.mr.cancelMrText(key.slice(0, slash), key.slice(slash + 1)).catch((error: unknown) => console.error(error));
      }
    });
    const sessions = [...this.#sessions.live.values()].map((live) => live.session);
    this.#sessions.live.clear();
    await Promise.all(sessions.map((session) => session.close()));
    await reapOrphanedSandboxes(factoryRoots(this.#settings.config));
    // Wait outside the lock because results are written under it.
    await lastReviews;
    await this.#peers.mr.judgements.drainJudgements();
    await this.#locks.locked(async () => undefined);
  }
}
