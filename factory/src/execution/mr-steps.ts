// MR preparation, delivery, and merge requests.
// Delivery checks must cover the exact commit sent to the host.
import { VisualStep, type VisualStepOptions } from './workflow-visual.js';
import { checkBranchCommit, checkDelivered, DESIGN_PROOF_REQUIRED, DesignReviewStep, refuseDesignHold, resumeHeldReview, reviewedTreeOf } from './workflow-design-proof.js';
import type { GateAnswer } from './workflow-dispatch-steps.js';
import { MOVE_STATES, notMerged, notMoved, sitsOnPart } from '../builds-on.js';
import type { DecisionNote } from '../decision-records.js';
import { FactoryError } from '../errors.js';
import { type Forge, type ForgeKind, forgeFor } from '../forge.js';
import { runGit } from '../git.js';
import type { GuardTerm } from '../guard.js';
import { checkBranchFree, isAncestor, savedRef, settleAfterPush, subjectOf } from '../handoff.js';
import { type Job, type JobMr, type JobState, now } from '../jobs.js';
import { checkContinuesOpen, pushedBranch, targetBranch } from '../continues.js';
import { isThere, MAX_UNREVIEWED_PATHS, mergeRequestLink, mrMessage, originUrl, pushBranch, rebaseInProgress, resolveTarget, unreviewedAgainMessage, unreviewedNote } from '../mr.js';
import { type MergeCheckObservation, MergeChecks } from '../merge-check.js';
import { buildPatch, notificationLine } from '../patch.js';
import type { Workspace } from '../registry.js';
import { ticketMerged } from '../setup.js';
import { endSession, type IdleOutcome } from '../session.js';
import { lastReviewHasSkill, lastReviewSkills } from '../skills.js';
import { implementerQuestion, recordQuestion } from '../question-stop.js';
import { type MergedInto, TEST_CODES } from '../test-command.js';
import { E2E_CODES } from '../e2e-command.js';
import { removeWorktree } from '../worktree.js';
import { type JobStorePort, type LivePort, type LockPort, lockedJob, type NoticePort, type RunnerPort, type SettingsPort, type StopPort } from './ports.js';
import type { MrContent, MrInput, MrOutcome, MrSaved, MrStatusOutcome, MrView } from './dto.js';
import { MrHostReads } from './mr-host.js';
import type { MrControl, MrHandover, MrReviews, MrStart, MrStatus, MrTurns } from './mr-peers.js';
import { landMergeRequest, type MrAction, type RemoteBranch, writeMrEvent } from './mr-landing.js';
import { cutOffError, MR_RETRY_CODES, mrFailure, RETRY_NEEDS_REVIEW } from './errors.js';
import { lastReviewNotStarted, removeLastReview } from './last-review-step.js';
import { exists, type Live } from './shared.js';
import { journaledChoice, journaledLaunch, planLaunch, savedChoice } from './continuation-journal.js';
import { hasStagedFix } from '../fix-history.js';
import { TestStep } from './test-step.js';
import { E2eStep } from './e2e-step.js';
import { DashboardScreenshotsStep } from './dashboard-screenshots-step.js';
import { capturedSince, DASHBOARD_SCREENSHOTS_MISSING, missingMessage, screenshotsReady } from '../dashboard-screenshots.js';
import { continueCommandChecks, FLOOR_UNMET, interruptedChecks, preparationStale, staleCheck } from './workflow-command-adapters.js';
import { checkSavedCommit, commitEffect, type DeliveryAttempt, openAttempt, type PushApproval, type PushDelivery, pushOutcome, type PushRequest, recoveryCommitEffect, settleDelivery } from './delivery-effects.js';
import { checkLandingFence, landingStore, scrubText } from './auto-land.js';
import { landsRecovered, recoversOnWorkflow, takeUpLanding } from './workflow-landing-recovery.js';
import { checkLandingHead, checkRecoveryPush, recoveryRequest } from './auto-land-hooks.js';
import { HUMAN_STOP, MrTextStep, type MrTurn } from './mr-text-step.js';
import { MrLimit } from './mr-limit.js';
import { atHeldStep, GO_ON_MESSAGE, heldError, heldPreparation, heldRoundGoOn } from './agent-holds.js';
import { admitGuardedRetry, atGuardedStop, guardedRetry } from './workflow-guarded-retry.js';
import { type CleanDeps, type CleanOutcome, checkPushApproval, checkPushGuard, guardTermsOf, isGuardError, type PrepareMrOptions, prepareWorkflowClean, retryAccepted, retryReady } from './mr-guards.js';
import { e2eRetryPin } from './e2e-baseline.js';
import { builtinStop, runLiveBuiltin } from './workflow-builtin-guards.js';
import { builtinRefusalStop } from './workflow-guarded-decisions.js';
import type { WorkflowPorts } from './workflow-dispatch-recovery.js';
import { checkpointStore, RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE } from './workflow-dispatch-recovery.js';
import { refuseOldRun } from './workflow-dispatch.js';
import { moveGoesOn } from './workflow-command.js';
import { admittedLaunch, launchOrStop } from './workflow-stock-launch.js';
import { settledBeforeStop } from './workflow-budget.js';
import { checkPushOids, readyStep } from './workflow-dispatch-adapters.js';
import { enterReview } from './workflow-guard-fix.js';
import { backToBase, CONFLICT_TITLE, conflictAt, conflictFixContent, metAtCommit, whyItStays } from './onto-target.js';
import { MrScreen } from './mr-screen.js';

export interface MrPeers {
  readonly control: MrControl;
  readonly handover: MrHandover;
  readonly reviews: MrReviews;
  readonly start: MrStart;
  readonly status: MrStatus;
  readonly turns: MrTurns; readonly visual?: VisualStepOptions;
}

// Bound and scrub the conflict details so the recovery advice fits in the stop message.
function conflictStays({ workspace, ticket }: Job, { ref, commit }: MergedInto, files: readonly string[], why: string): string {
  const named = `${files.slice(0, 10).join(', ')}${files.length > 10 ? ` and ${files.length - 10} more` : ''}`;
  const bounded = (text: string): string => scrubText(text).slice(0, 300);
  return `The change conflicts with ${ref} (${commit.slice(0, 12)}) in ${bounded(named)}. The Implementer did not get the conflict, because its worktree may not move onto ${ref}: ${bounded(why)}. `
    + `Nothing was committed; the worktree is on its base again. Take the reason away and send "Go on.", or start again with the files: sf restart ${workspace} ${ticket} --keep-files.`;
}

export class MrPart {
  readonly #store: JobStorePort;
  readonly #locks: LockPort;
  readonly #sessions: LivePort;
  readonly #runner: RunnerPort;
  readonly #notice: NoticePort;
  readonly #settings: SettingsPort;
  readonly #peers: MrPeers;
  readonly #mergeChecks: MergeChecks;
  readonly #hostReads: MrHostReads;
  readonly #tests: TestStep;
  readonly #e2e: E2eStep;
  readonly #screens: DashboardScreenshotsStep;
  readonly #mrText: MrTextStep;
  readonly #visual: VisualStep; readonly #design: DesignReviewStep; readonly #limit: MrLimit;
  readonly #screen: MrScreen;

  constructor(store: JobStorePort, locks: LockPort, sessions: LivePort, runner: RunnerPort, notice: NoticePort, settings: SettingsPort, stop: StopPort, peers: MrPeers) {
    this.#store = store;
    this.#locks = locks;
    this.#sessions = sessions;
    this.#runner = runner;
    this.#notice = notice;
    this.#settings = settings;
    this.#peers = peers;
    this.#mergeChecks = new MergeChecks({ store, locks, sessions, settings, stop });
    this.#hostReads = new MrHostReads({ store, locks, settings, forge: (job) => this.#forge(job), event: (job, action) => this.#mrEvent(job, action) });
    this.#tests = new TestStep({ store, locks, sessions, runner, settings, stop, fix: (current, content, options, note) => this.#peers.turns.fix(current, content, options, note) });
    this.#e2e = new E2eStep({ store, locks, sessions, runner, settings, stop, fix: (current, content, options, note) => this.#peers.turns.fix(current, content, options, note) });
    this.#mrText = new MrTextStep({ store, sessions, settings, session: (job, workspace) => this.#peers.turns.session(job, workspace), admit: (job) => admittedLaunch({ store, locks, settings }, job, 'mr_text') });
    this.#screens = new DashboardScreenshotsStep({ store, locks, sessions, runner, settings, stop });
    this.#visual = new VisualStep({ store, locks, sessions, runner, settings, stop }, peers.visual);
    this.#design = new DesignReviewStep({ store, locks, sessions, runner, settings, stop });
    this.#limit = new MrLimit({ store, sessions, stop, mrText: this.#mrText, control: () => this.#peers.control });
    this.#screen = new MrScreen(store, locks, settings, { settled: (workspace, ticket) => this.settled(workspace, ticket), commitToSend: (job, checkout, request) => this.#commitToSend(job, checkout, request), mergeRequestHost: (workspace) => this.mergeRequestHost(workspace) });
  }

  // Hold the operation lock. Leave an open rebase untouched for the user to finish or abort.
  // Settle MR text as a human stop first. A budget stop takes precedence over the rebase stop.
  // A missing worktree has no rebase. An inconclusive check throws so delivery cannot proceed.
  async stopForOpenRebase(job: Job, live: Live, note?: DecisionNote): Promise<boolean> {
    const open = await this.#locks.gitLocked(job.workspace, async () => (await isThere(live.cwd)) && (await rebaseInProgress(live.cwd)));
    if (!open) return false;
    if (job.state === 'preparing_mr') await this.#mrText.settle(job, HUMAN_STOP);
    if (await settledBeforeStop(this.#workflowPorts(), job)) return true;
    const error = { code: 'mr_conflict', message: `A rebase is in progress in the worktree of ${job.workspace}/${job.ticket}. It was left as it is. Finish or abort it there, then tell the Implementer to go on.` };
    if (job.state === 'preparing_mr') {
      await this.#store.transition(job, 'needs_human', 'mr_turn_end', error, undefined, note);
    } else {
      await this.#store.transition(job, 'needs_human', 'publish', error, undefined, note);
    }
    return true;
  }

  async mrIdle(job: Job, live: Live, outcome: IdleOutcome, visual?: GateAnswer): Promise<void> {
    const cwd = live.cwd;
    // Record the settings these checks use in the stop's decision row.
    const used: Workspace = { ...live.workspace };
    const needsHuman = async (code: string, message: string): Promise<Job> => {
      return this.#store.transition(job, 'needs_human', 'mr_turn_end', { code, message }, undefined, { workspace: used });
    };
    try {
      const result = outcome.settled?.ref?.path;
      // Check for an open rebase again because reviews or captures may have run since idle.
      if (await this.stopForOpenRebase(job, live, result === undefined ? undefined : { results: [result] })) return;
      // Settle an open MR text send before publishing a stop. A launch hold does not count
      // as a failed send. A stale hold publishes no stop.
      if (await this.#limit.writerIdle(job, live, outcome)) return;
      if (!outcome.ok) {
        const held = outcome.hold === undefined ? undefined : await heldError({ store: this.#store, locks: this.#locks, settings: this.#settings }, job, outcome.hold);
        await this.#mrText.settle(job, outcome.hold === undefined ? { status: 'fail', reason: 'provider failed' } : HUMAN_STOP);
        await (outcome.hold !== undefined && held === undefined ? undefined : needsHuman(held?.code ?? outcome.code, held?.message ?? outcome.message));
        return;
      }
      const question = await implementerQuestion(this.#store.jobs, job, cwd);
      if (question !== undefined) {
        await this.#mrText.settle(job, HUMAN_STOP);
        await recordQuestion(this.#store.jobs, await needsHuman(question.code, question.message));
        return;
      }
      const shots = await screenshotsReady(this.#store.jobs, job, await this.#settings.resolve(job.workspace).catch(() => live.workspace));
      if (shots.eligible && shots.capture === undefined) {
        await this.#mrText.settle(job, HUMAN_STOP);
        await needsHuman(DASHBOARD_SCREENSHOTS_MISSING, missingMessage(job.iteration, 'no complete, readable set of them is published.'));
        return;
      }
      // Use the job's recorded skills for the stop message, with the registry key as fallback.
      used.lastReviewSkill = (await this.#settings.resolve(job.workspace).catch(() => live.workspace)).lastReviewSkill;
      const follows = await lastReviewSkills(this.#settings.config.stateDir, this.#store.jobs.eventsPath(job.workspace, job.ticket), used.lastReviewSkill);
      // Load guard terms first so draft validation can mask sensitive text in its error message.
      let terms: GuardTerm[];
      try {
        ({ terms, guarded: used.guard } = await guardTermsOf(this.#settings, live.workspace));
      } catch (error) {
        if (isGuardError(error)) {
          await this.#mrText.settle(job, { status: 'needs_human', reason: 'guard refused' });
          await needsHuman(error.code, error.message);
          return;
        }
        throw error;
      }
      const product = (used.product = (await this.#settings.resolve(job.workspace).catch(() => live.workspace)).product) === true;
      const draft = await this.#mrText.validate(job, live, terms, product);
      if (draft.kind === 'rewrite') return;
      // Settle session costs before reporting a draft error. A budget stop takes precedence.
      if (draft.kind !== 'valid') {
        await ((await settledBeforeStop(this.#workflowPorts(), job)) ? undefined : needsHuman(draft.kind === 'invalid' ? draft.code : 'guard_hit', draft.message));
        return;
      }
      const { factoryText, userText, saved, usersOwn } = draft;
      const mrText = { text: draft.text };
      const targetCommit = job.target_commit!;
      const reviewedTree = await reviewedTreeOf(this.#store.jobs, job);
      const gated = visual ?? (await this.#settings.steps?.gate(job, 'mr_text', { status: 'pass' }, { expect: ['last_review_triage', 'commit'] }));
      if (gated?.go === false && gated.wait === 'visual') {
        return this.#visual.start(gated.job, live.workspace, gated.attempt!, (held, answer) => this.mrIdle(held, live, outcome, answer));
      }
      if (gated?.go === false && gated.wait === 'design_review') return await this.#design.start(gated.job, gated.attempt!, (held) => this.mrIdle(held, live, outcome), () => this.#mrText.settle(job, HUMAN_STOP));
      if (gated?.go === false) {
        const notStarted = lastReviewNotStarted(job.iteration, await lastReviewHasSkill(follows, this.#store.jobs.dir(job.workspace, job.ticket)));
        await (gated.wait !== 'last_review' ? this.#mrText.settle(job, HUMAN_STOP) : (await this.#peers.reviews.holdsMr?.(gated.job, (held) => this.mrIdle(held, live, outcome), true, gated.attempt?.startedAt)) ? undefined : needsHuman('mr_failed', notStarted));
        return;
      }
      const commitInput = { baseCommit: job.base_commit!, targetCommit, mrText: mrText.text, onlyOwn: job.builds_on !== null, ...(reviewedTree !== undefined ? { reviewedTree } : {}) };
      // Commit directly on the recovered branch's merge so the next push builds on it.
      const commit = (current: Job, at: string, input: typeof commitInput, given?: DeliveryAttempt): ReturnType<typeof commitEffect> => (current.landing_recovery === undefined
        ? commitEffect(this.#store.jobs, this.#locks, current, at, input, given)
        : recoveryCommitEffect(this.#store.jobs, this.#locks, current, at, { parent: current.landing_recovery.fix_parent_sha ?? '', mrText: input.mrText, reviewedTree: input.reviewedTree }, given));
      const guarded = await runLiveBuiltin(this.#workflowPorts(), job, 'commit', { commit: (current, { cwd: at, ...input }, given) => commit(current, at, input, given) }, { input: { cwd, ...commitInput }, ...(gated?.attempt !== undefined ? { attempt: gated.attempt } : {}) });
      if (guarded.kind === 'refused' || guarded.kind === 'stale' || guarded.kind === 'cancelled') {
        await (guarded.kind === 'refused' ? builtinStop(this.#workflowPorts(), job, guarded).then((stop) => needsHuman(stop.code, stop.message)) : this.#mrText.settle(job, HUMAN_STOP));
        return;
      }
      const prepared = guarded.kind === 'done' ? (guarded.value as Awaited<ReturnType<typeof commitEffect>>) : await commit(job, cwd, commitInput, gated?.attempt);
      if (prepared.kind === 'conflict') {
        await this.#conflictFix(job, live, used);
        return;
      }
      if ((prepared.kind !== 'ready' ? await this.#settings.steps?.gate(job, 'commit', { status: prepared.kind === 'failed' ? 'fail' : 'needs_human' }) : undefined)?.go === false) return;
      if (prepared.kind === 'failed') {
        await needsHuman(prepared.failure.code, prepared.failure.message);
        return;
      }
      if (prepared.kind === 'unreviewed') {
        await this.#unreviewed(job, live, outcome, prepared.paths, prepared.repeated);
        return;
      }
      if (userText !== undefined) {
        await this.#store.jobs.writeMrFactoryText(job.workspace, job.ticket, factoryText);
        // Save the user's draft with the Checks section that went into the commit.
        if (usersOwn && userText !== saved) await this.#store.jobs.writeMrText(job.workspace, job.ticket, userText);
        await this.#store.jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type: 'mr_edited', action: 'factory_new' });
      } else {
        await this.#store.jobs.writeMrText(job.workspace, job.ticket, factoryText);
        await this.#store.jobs.removeMrFactoryText(job.workspace, job.ticket);
      }
      await this.#ready(job, live.cwd, live.workspace, mrText.text);
    } catch (error) {
      console.error(error);
      await this.#mrText.settle(job, HUMAN_STOP).catch((settleError: unknown) => console.error(settleError));
      await needsHuman('mr_failed', `MR preparation failed inside the factory: ${(error as Error).message}`.slice(0, 1000));
    }
  }

  // Restore the reviewed change to its base before trying the merge for the conflict Fix.
  // Never throws. On error, try to stop the same run if it is still preparing its MR.
  // Read the saved job for that stop because the Fix may have written a new base.
  async #conflictFix(job: Job, live: Live, used: Workspace): Promise<void> {
    const { workspace: name, ticket } = job;
    const ports = { store: this.#store, settings: this.#settings, locks: this.#locks };
    const into = { ref: sitsOnPart(job) ? job.builds_on! : live.mr?.targetRef ?? job.base, commit: job.target_commit!, base: job.base_commit! };
    try {
      const change = await backToBase(ports, job);
      // Use the part's base for the merge so changes from the ticket below do not conflict too.
      const merge = { checkout: live.workspace.workCheckout, gitLocked: <T>(work: () => Promise<T>): Promise<T> => this.#locks.gitLocked(name, work), signal: new AbortController().signal };
      const { onto, said } = await conflictAt(merge, into, change, job.builds_on === null ? undefined : into.base);
      const stays = await whyItStays(ports, job, into, onto.tree);
      if (stays === undefined) {
        const { commit_tree: reviewed } = await this.#store.jobs.readMeta(name, ticket, job.iteration);
        await this.#peers.turns.fix(job, conflictFixContent(into, reviewed!, said, metAtCommit(into)), { title: CONFLICT_TITLE, fromTests: true, onto }, { by: 'rule' });
        return;
      }
      if ((await this.#settings.steps?.gate(job, 'commit', { status: 'needs_human' }))?.go === false) return;
      await this.#store.transition(job, 'needs_human', 'mr_turn_end', { code: 'mr_conflict', message: conflictStays(job, into, onto.files ?? [], stays) }, undefined, { workspace: used });
    } catch (error) {
      console.error(error);
      const message = `MR preparation failed inside the factory: ${error instanceof Error ? error.message : String(error)}`.slice(0, 1000);
      try {
        const current = await this.#store.jobs.read(name, ticket);
        if (current?.created_at !== job.created_at || current.state !== 'preparing_mr') return;
        await this.#store.transition(current, 'needs_human', 'mr_turn_end', { code: 'mr_failed', message }, undefined, { workspace: used });
      } catch (stopError) {
        console.error(stopError);
      }
    }
  }

  get judgements(): Pick<VisualStep, 'judging' | 'cancelJudgement' | 'cancelJudgements' | 'drainJudgements'> { return this.#visual; }
  // Under the operation lock, settle an open MR text send as a human stop.
  cancelMrText(workspaceName: string, ticket: string): Promise<void> {
    return this.#mrText.cancel(workspaceName, ticket);
  }

  // Publish a tree mismatch for review against the same base. If the iteration was itself published
  // for a mismatch, stop without publishing another iteration or unreviewed_change event.
  async #unreviewed(job: Job, live: Live, outcome: Extract<IdleOutcome, { ok: true }>, paths: string[] | null, repeated: boolean): Promise<void> {
    if (repeated) {
      await this.#store.transition(job, 'needs_human', 'mr_turn_end', { code: 'unreviewed_change', message: unreviewedAgainMessage(job.iteration, paths).slice(0, 1000) });
      return;
    }
    const named = paths?.slice(0, MAX_UNREVIEWED_PATHS) ?? null;
    const more = paths === null ? 0 : Math.max(0, paths.length - MAX_UNREVIEWED_PATHS);
    await this.#store.jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type: 'unreviewed_change', paths: named, more });
    const { job: published, changes } = await this.#peers.turns.publish(job, live, outcome, await buildPatch(live.cwd, job.base_commit!), [unreviewedNote(job.iteration, paths)]);
    try {
      const moved = await this.#store.transition(published, 'awaiting_review', 'mr_turn_end', undefined, [notificationLine(changes)]);
      await ((await enterReview(this.#workflowPorts(), moved)) ? this.#peers.reviews.startReview(moved) : undefined);
    } catch (error) {
      console.error(error);
      // Only log a failed stop here because the outer handler would write the pre-publication job.
      await this.#reviewNotReached(published, error as Error).catch((stopError: unknown) => console.error(stopError));
    }
  }

  // Keep the published iteration and its quick-fix judgement even if the state write failed.
  // Block Retry here because Go on sends the published change through review first.
  async #reviewNotReached(published: Job, error: Error): Promise<void> {
    const read = await this.#store.jobs.read(published.workspace, published.ticket);
    if (read?.created_at !== published.created_at || (read.state !== 'preparing_mr' && read.state !== 'awaiting_review')) return;
    const current = read.iteration === published.iteration ? read : published;
    const failure = { code: 'mr_failed', message: `MR preparation failed inside the factory: ${error.message}`.slice(0, 1000) };
    const stopped: Job = { ...current, mr_conflict_turn: true };
    if (current.state === 'preparing_mr') {
      await this.#store.transition(stopped, 'needs_human', 'mr_turn_end', failure);
    } else {
      await this.#store.transition(stopped, 'needs_human', 'verdict', failure);
    }
  }

  #ready(job: Job, cwd: string, workspace: Workspace, mrText: string): Promise<void> {
    return readyStep({
      store: this.#store, sessions: this.#sessions, settings: this.#settings,
      lastFiles: (current) => this.#peers.status.lastFiles(current), handOver: (ready, at, content, attempt) => this.#guardedHandOver(ready, at, content, attempt),
      ...(this.#settings.steps !== undefined ? { steps: this.#settings.steps } : {}),
    }, job, cwd, workspace, mrText);
  }

  markClean(workspaceName: string, ticket: string, sensitive: string[] = []): Promise<{ state: JobState; iteration: number; branch: string }> {
    return this.#peers.control.request(workspaceName, ticket, { kind: 'clean', sensitive }) as Promise<{ state: JobState; iteration: number; branch: string }>;
  }

  // The caller must validate the job state before passing accepted: Accept skips this state check.
  checkPrepareMr(job: Job, accepted = false): boolean {
    const retry = !accepted && job.state === 'needs_human' && job.mr_attempts > 0 && job.worktree !== null && job.prepared_commit === null;
    if (!(job.state === 'awaiting_review' || retry || accepted)) {
      throw new FactoryError('invalid_state', `mark_clean needs awaiting_review (or needs_human after an MR preparation); the job is ${job.state}.`);
    }
    return retry;
  }

  // An accepted Retry can end in a decision of the workflow, for example a cost stop.
  async retryMr(workspaceName: string, ticket: string, byFactory = false): Promise<{ state: JobState; iteration: number; branch: string } | { state: JobState; decision: string }> {
    const job = await this.#store.job(workspaceName, ticket);
    refuseOldRun(job);
    if (job.state === 'needs_human' && job.error?.code === 'mr_push_failed') {
      throw new FactoryError('push_approval_required', `The failed push of ${workspaceName}/${ticket} goes again only with your approval of its commit: use Push again on the Merge request screen, or sf approve --commit ${job.prepared_commit ?? '<full OID of the prepared commit>'}.`);
    }
    return this.#peers.control.request(workspaceName, ticket, { kind: 'retry' }, byFactory) as ReturnType<MrPart['retryMr']>;
  }

  // A new iteration published without review must be reviewed before Retry can prepare it.
  checkRetryMr(job: Job): void {
    if (job.handover !== undefined && job.handover.step !== null) {
      throw cutOffError(job, job.handover.step);
    }
    const code = job.error?.code;
    const what = `the job is ${job.state}${code !== undefined ? ` (${code})` : ''}`;
    if (!atHeldStep(job) && !atGuardedStop(job) && (job.state !== 'needs_human' || code === undefined || !(MR_RETRY_CODES.includes(code) || code === FLOOR_UNMET))) {
      throw new FactoryError('invalid_state', `sf retry needs needs_human after a transient MR preparation failure (${MR_RETRY_CODES.join(', ')}) or the workflow's quality floor (${FLOOR_UNMET}); ${what}.`);
    }
    if (job.mr_conflict_turn) {
      throw new FactoryError('invalid_state', RETRY_NEEDS_REVIEW);
    }
    if (job.worktree === null || job.prepared_commit !== null) {
      throw new FactoryError('invalid_state', `sf retry needs the job's worktree and no prepared commit; ${what}${job.worktree === null ? ', without a worktree' : ', with a prepared commit'}.`);
    }
  }

  async retryMrInRunner(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; branch: string }> {
    const held = await this.#store.jobs.read(workspaceName, ticket);
    const goOn = held !== undefined && ((atHeldStep(held) && !(await heldPreparation(this.#store.jobs, held, GO_ON_MESSAGE))) || (atGuardedStop(held) && (await heldRoundGoOn(this.#workflowPorts(), held, GO_ON_MESSAGE))));
    if (held !== undefined && goOn && this.#peers.turns.sayInRunner !== undefined) return { ...(await this.#peers.turns.sayInRunner(workspaceName, ticket, GO_ON_MESSAGE)), iteration: held.iteration, branch: held.branch };
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      const job = await this.#store.job(workspaceName, ticket);
      // Resume a saved Fix first because its entry may have moved the cursor off the held step.
      if (atGuardedStop(job) && (await this.#stagedChecksFix(job))) {
        const { state, iteration, branch } = await this.#store.job(workspaceName, ticket);
        return { state, iteration, branch };
      }
      if (atGuardedStop(job)) return guardedRetry({ ...this.#workflowPorts(), replay: (next, check) => this.replayPreparation(next, undefined, check), visual: (next) => this.replayVisual(next), handover: (held) => this.#handOverAgain(held) }, job, async () => this.prepareMr(job, await retryAccepted(this.#store.jobs, job), { retry: true }));
      const reviewed = await resumeHeldReview(this.#workflowPorts(), job, (next) => this.replayVisual(next));
      if (reviewed !== undefined) return reviewed;
      this.checkRetryMr(job);
      const accepted = await retryReady(this.#store.jobs, job);
      // Remove the failed review so preparation runs a new one.
      if (job.error!.code === 'last_review_failed') await removeLastReview(this.#store.jobs, job);
      const pin = await e2eRetryPin(this.#workflowPorts(), job);
      try {
        return await this.prepareMr(job, accepted, { retry: true, ...(pin !== undefined ? { pinned: pin } : {}) });
      } catch (error) {
        // Save another transient stop, except for a pinned E2E Retry that keeps its original stop.
        if (error instanceof FactoryError && MR_RETRY_CODES.includes(error.code) && pin === undefined) {
          await this.#store.transition(job, 'needs_human', 'mr_retry', { code: error.code, message: error.message });
        }
        throw error;
      }
    });
  }

  // Check admission in Retry order so a batched Yes reports the same refusal without starting work.
  async admitRetry(job: Job): Promise<void> {
    if (atGuardedStop(job)) {
      return (await heldRoundGoOn(this.#workflowPorts(), job, GO_ON_MESSAGE)) ? undefined : admitGuardedRetry(this.#workflowPorts(), job, () => retryAccepted(this.#store.jobs, job));
    }
    this.checkRetryMr(job);
    if (!atHeldStep(job) || (await heldPreparation(this.#store.jobs, job, GO_ON_MESSAGE))) {
      await retryReady(this.#store.jobs, job);
      await e2eRetryPin(this.#workflowPorts(), job);
    }
  }

  checkMove(job: Job): void {
    if (job.handover !== undefined && job.handover.step !== null) {
      throw cutOffError(job, job.handover.step);
    }
    if (!MOVE_STATES.includes(job.state) || !sitsOnPart(job)) {
      throw new FactoryError('invalid_state', `The move onto the base needs ready_for_human_review or handed_over and a change on the part ${job.ticket} builds on; ${job.workspace}/${job.ticket} is ${job.state}${sitsOnPart(job) ? '' : ', on its base'}.`);
    }
  }

  // Check the branch's design proof while the job names a prepared commit. If the move already
  // cleared the checkpoint results, use the attempts' own records for that proof.
  moveInRunner(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; branch: string }> {
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      const job = await this.#store.job(workspaceName, ticket);
      this.checkMove(job);
      const workspace = await this.#settings.resolve(workspaceName);
      const buildsOn = job.builds_on!;
      if (!(await ticketMerged(this.#store.jobs, { workspace: workspaceName, ticket: buildsOn }, workspace.workCheckout))) throw notMerged(job.ticket, buildsOn);
      const goesOn = await moveGoesOn(this.#workflowPorts(), job);
      const { worktree } = job;
      if (worktree === null || !(await exists(worktree))) {
        throw new FactoryError('worktree_missing', `The worktree of ${workspaceName}/${ticket} is missing; sf reset the ticket and start again.`);
      }
      await this.#locks.gitLocked(workspaceName, async () => {
        await checkBranchFree(workspace.workCheckout, worktree, job.branch, ticket);
        if (job.prepared_commit !== null) await checkBranchCommit(this.#store.jobs, job, workspace.workCheckout, goesOn);
        await resolveTarget(workspace.workCheckout, targetBranch(job));
      });
      const moving = { ...job, prepared_commit: null };
      // Clearing the prepared commit applies the move before Clean checks the cursor.
      await (job.prepared_commit === null ? undefined : this.#store.jobs.write(moving));
      return this.prepareMr(moving, [], { move: true });
    });
  }

  // Hold the operation lock. beforeGuard records the ledger settlement before scanning, so it
  // survives a guard refusal. onAccepted records the override or Skip after Clean's checks pass.
  async prepareMr(job: Job, sensitive: string[], options: PrepareMrOptions = {}): Promise<{ state: JobState; iteration: number; branch: string }> {
    const { workspace: workspaceName, ticket } = job;
    const { onAccepted } = options;
    const guarded = await runLiveBuiltin(this.#workflowPorts(), job, 'clean', { clean: (current, paths, given) => prepareWorkflowClean(this.cleanDeps(), current, paths, { ...options, ...given }) }, { sensitive, ...(options.retry === true ? { retry: true } : {}) });
    if (guarded.kind === 'refused') {
      const next = await this.#store.transition(job, 'needs_human', 'fix', await builtinStop(this.#workflowPorts(), job, guarded), undefined, { by: 'rule' });
      return { state: next.state, iteration: next.iteration, branch: next.branch };
    }
    if (guarded.kind === 'stale' || guarded.kind === 'cancelled') {
      const now = await this.#store.job(workspaceName, ticket);
      return { state: now.state, iteration: now.iteration, branch: now.branch };
    }
    const clean = guarded.kind === 'done' ? (guarded.value as CleanOutcome) : await prepareWorkflowClean(this.cleanDeps(), job, sensitive, options);
    if (clean.kind === 'staged') {
      const fixing = await this.#store.job(workspaceName, ticket);
      return { state: fixing.state, iteration: fixing.iteration, branch: fixing.branch };
    }
    if (clean.kind === 'stop') {
      const next = await this.#store.transition(job, 'needs_human', 'fix', { code: clean.code, message: clean.message }, undefined, { by: 'rule', ...(clean.guarded === null ? {} : { workspace: { ...clean.workspace, guard: clean.guarded } }) });
      return { state: next.state, iteration: next.iteration, branch: next.branch };
    }
    if (clean.kind === 'fix') {
      // Check the frozen workflow can take the Guard Fix before writing it.
      if ((await this.#settings.steps?.takesGuardFix?.(job)) !== true) {
        throw new FactoryError(RECOVERY_INVALID, RECOVERY_INVALID_MESSAGE);
      }
      const { iteration } = await this.#peers.turns.fix(job, clean.content, { title: 'Guard', fromStop: job.state === 'needs_human' }, { by: 'rule', workspace: { ...clean.workspace, guard: clean.guarded } });
      return { state: 'working', iteration, branch: job.branch };
    }
    const { workspace, target, afterTextTurn } = clean;
    const attempts = job.mr_attempts;
    const attempt = attempts + 1;
    // A part records the commit of the ticket below, or null once it moves onto its own base.
    const onPart = job.builds_on !== null ? { builds_on_commit: target.onPart ? target.commit : null } : {};
    const offPart = sitsOnPart(job) && !target.onPart;
    const gated = await this.#settings.steps?.gate(job, 'prepare', { status: 'pass', target: target.commit, offPart }, { expect: ['tests', 'e2e', 'mr_text'] });
    if (gated?.go === false) {
      const stopped = await this.#store.job(workspaceName, ticket);
      return { state: stopped.state, iteration: stopped.iteration, branch: stopped.branch };
    }
    // Journal the launch before changing state so pickup knows preparation still has work to do.
    await planLaunch(job, 'mr_prep', attempt, gated?.fresh ?? null);
    const entering: Job = { ...job, target_commit: target.commit, mr_attempts: attempt, mr_conflict_turn: false, ...onPart };
    const next = await this.#peers.start.syncTask(workspace, options.move === true ? await this.#store.transition(entering, 'preparing_mr', 'move')
      : await this.#store.transition(entering, 'preparing_mr', 'prepare_mr', undefined, undefined, { ...options.note, by: options.retry === true ? { command: 'retry', actor: 'unknown' } : onAccepted !== undefined ? { command: 'accept', actor: 'user' } : options.note?.by ?? 'rule' }));
    // Keep check, capture, and last-review errors out of the writer's draft instructions.
    const previousError = afterTextTurn && ![...TEST_CODES, ...E2E_CODES, 'last_review_failed', DASHBOARD_SCREENSHOTS_MISSING, FLOOR_UNMET].includes(job.error?.code ?? '') ? job.error?.message : undefined;
    const turn: MrTurn = { targetRef: target.ref, targetCommit: target.commit, attempt, previousError };
    const commands = await this.#settings.resolve(workspaceName).catch(() => workspace);
    await journaledLaunch(next, 'mr_prep', attempt, gated?.fresh ?? null, () => continueCommandChecks(this.#tests, this.#e2e, next, workspace, commands, {
      attempts, passed: (job, at) => this.#screens.continue(job, at, false, (shown, from) => launchOrStop({ store: this.#store, locks: this.#locks, settings: this.#settings }, shown, 'mr_text', () => this.#mrText.launch(shown, from, turn))), ...(gated?.fresh !== undefined ? { retried: gated.fresh } : {}), admit: (shown, handler) => admittedLaunch({ store: this.#store, locks: this.#locks, settings: this.#settings }, shown, handler), stale: preparationStale(this.#store.jobs, offPart), recovered: recoversOnWorkflow(next),
      ...(gated?.onWorktree === true ? { onWorktree: true } : {}),
    }));
    return { state: next.state, iteration: next.iteration, branch: next.branch };
  }

  // Hold the operation lock. Resume a saved Fix before any guard or check can pass it.
  // If journaled, save that choice first. Replay honours a different choice already saved.
  async #stagedChecksFix(job: Job, journal = false): Promise<boolean> {
    if (journal && ![undefined, 'staged_fix'].includes(await savedChoice(job, 'prepare'))) return false;
    if (journal && (await hasStagedFix(this.#store.jobs, job))) await journaledChoice(job, 'prepare', () => 'staged_fix');
    return (await this.#peers.turns.resumeFix?.(job)) === true;
  }

  // Hold the operation lock. Replay uses the saved target and reruns the pending Retry's check.
  // On pickup, reuse only captures at or after captureSince. Rerun checks whose records are
  // settled but whose join children are open so those children can finish.
  async replayPreparation(job: Job, captureSince?: string, retried?: 'tests' | 'e2e'): Promise<void> {
    const rerun = captureSince === undefined ? [] : await interruptedChecks(this.#store.jobs, job, await (await checkpointStore(this.#workflowPorts(), job)).load().catch(() => undefined));
    const workspace = await this.#settings.resolve(job.workspace);
    const turn: MrTurn = { targetRef: targetBranch(job), targetCommit: job.target_commit!, attempt: job.mr_attempts, previousError: undefined };
    if (await this.#stagedChecksFix(job)) return;
    const reuse = captureSince === undefined || (await capturedSince(this.#store.jobs, job, workspace, captureSince));
    await continueCommandChecks(this.#tests, this.#e2e, job, workspace, workspace, {
      attempts: job.mr_attempts, passed: (current, at) => this.#screens.continue(current, at, reuse, (shown, from) => launchOrStop({ store: this.#store, locks: this.#locks, settings: this.#settings }, shown, 'mr_text', () => this.#mrText.launch(shown, from, turn))), ...(retried !== undefined ? { retried } : {}), rerun, admit: (shown, handler) => admittedLaunch({ store: this.#store, locks: this.#locks, settings: this.#settings }, shown, handler), stale: staleCheck(this.#store.jobs), recovered: recoversOnWorkflow(job),
    });
  }

  // Hold the operation lock. Revalidate the saved draft without another MR text turn.
  // Resume a saved conflict Fix first so replay cannot commit over it.
  async replayVisual(job: Job): Promise<void> {
    if (await this.#stagedChecksFix(job)) return;
    this.#peers.turns.session(job, await this.#settings.resolve(job.workspace));
    const live = this.#sessions.live.get(`${job.workspace}/${job.ticket}`)!;
    live.mr ??= { targetRef: targetBranch(job) };
    // The synthetic outcome stands in for the turn that wrote the saved draft.
    await this.mrIdle(job, live, { ok: true, sessionId: job.session_id ?? '', text: '', denials: [], startedAt: now(), result: {} as Extract<IdleOutcome, { ok: true }>['result'] });
  }

  async #guardedHandOver(ready: Job, at: Workspace, content: MrContent, attempt?: DeliveryAttempt): ReturnType<MrHandover['handOver']> {
    const guarded = await runLiveBuiltin(this.#workflowPorts(), ready, 'handover', { handover: (current, workspace, given, own) => this.#peers.handover.handOver(current, workspace, given, own) },
      { content, ...(attempt !== undefined ? { attempt } : {}) }, { workspace: at });
    if (guarded.kind === 'classic') return this.#peers.handover.handOver(ready, at, content, attempt);
    if (guarded.kind === 'done') return guarded.value as Awaited<ReturnType<MrHandover['handOver']>>;
    const error = guarded.kind === 'refused' ? await builtinStop(this.#workflowPorts(), ready, guarded) : { code: 'handover_interrupted', message: 'The hand-over\'s attempt is no longer the job\'s current one; nothing was handed over.' };
    return { ok: false, job: ready, error };
  }

  // Hold the operation lock. A guarded refusal, interruption, or missing design proof stops the
  // job for the user. Other handover failures are recorded as skipped.
  async #handOverAgain(held: Job): Promise<{ state: JobState; iteration: number; branch: string }> {
    const ready = await this.#store.transition(held, 'ready_for_human_review', 'repair_handover', undefined, undefined, { by: { command: 'retry', actor: 'unknown' } });
    const content = await this.mrContent(ready);
    const outcome = await this.#guardedHandOver(ready, await this.#settings.resolve(ready.workspace), content);
    const next = outcome.ok
      ? await this.#store.transition(outcome.job, 'handed_over', 'hand_over', undefined, [content.title])
      : ['handover_interrupted', DESIGN_PROOF_REQUIRED].includes(outcome.error.code) || builtinRefusalStop(outcome.error)
        ? await this.#store.transition(outcome.job, 'needs_human', 'hand_over', outcome.error)
        : await this.#store.jobs.write({ ...outcome.job, handoff_skipped: outcome.error }).then(() => outcome.job);
    return { state: next.state, iteration: next.iteration, branch: next.branch };
  }

  #workflowPorts(): WorkflowPorts {
    return { store: this.#store, locks: this.#locks, settings: this.#settings };
  }

  cleanDeps(): CleanDeps {
    return {
      store: this.#store, locks: this.#locks, settings: this.#settings, sessions: this.#sessions, checkPrepare: (job, accepted) => this.checkPrepareMr(job, accepted),
      checkRetry: (job) => this.checkRetryMr(job), unaccepted: (job, sensitive) => this.#peers.reviews.unaccepted(job, sensitive), stagedFix: (job) => this.#stagedChecksFix(job, true),
    };
  }

  #checkGuard(job: Job, workspace: Workspace, commit: string | undefined): Promise<void> {
    return checkPushGuard(this.#store.jobs, this.#settings, job, workspace, commit);
  }

  // Approve requires the exact run and commit authorised by the request or its delivery.
  // Never infer approval from the job record.
  approve(workspaceName: string, ticket: string, asIs = false, delivery?: PushDelivery, given?: PushApproval): Promise<MrOutcome> {
    const approval = delivery?.approval ?? given;
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      // Check again after the runner drains because it may have changed the job.
      this.#checkApprovable(await this.#store.job(workspaceName, ticket), 'approve');
      await checkLandingFence(this.#settings.config.stateDir, workspaceName, ticket);
      await this.settled(workspaceName, ticket);
      const job = await this.#store.job(workspaceName, ticket);
      this.#checkOrigin(job, delivery);
      this.#checkApprovable(job, 'approve');
      const workspace = await this.#settings.resolve(workspaceName);
      return this.#guardedPush(job, workspace, { kind: 'approve', asIs }, approval, delivery?.attempt, (attempt) => this.#approve(job, workspace, asIs, undefined, attempt, undefined, approval));
    });
  }

  // Hold the operation lock. Send directly only if verified recovery has no push at this position.
  async #guardedPush(job: Job, workspace: Workspace, request: PushRequest, approval: PushApproval | undefined, supplied: DeliveryAttempt | undefined, send: (attempt: DeliveryAttempt | undefined) => Promise<MrOutcome>): Promise<MrOutcome> {
    // Check approval before the builtin can run. When the commit is unknown, check only the run
    // and OID format. Compare against the actual commit again before sending.
    const sends = await this.#commitToSend(job, workspace.workCheckout, request);
    checkPushApproval(job, sends, approval, sends !== undefined);
    const attempt = supplied ?? openAttempt();
    const guarded = await runLiveBuiltin(this.#workflowPorts(), job, 'push', { push: (_job, _request, given) => send(given) }, { request, attempt, ...(approval !== undefined ? { approval } : {}) });
    if (guarded.kind === 'classic') return send(supplied);
    if (guarded.kind === 'done') return guarded.value as MrOutcome;
    if (guarded.kind === 'refused') throw new FactoryError(guarded.code, `${guarded.message} (${guarded.refusal.reason})`);
    throw new FactoryError('invalid_state', `The push of ${job.workspace}/${job.ticket} is no longer the job's current step; nothing was sent.`);
  }

  async #commitToSend(job: Job, checkout: string, request: PushRequest): Promise<string | undefined> {
    if (job.state !== 'handed_over' && !(request.kind === 'approve' && request.asIs)) return job.prepared_commit ?? undefined;
    const tip = (await runGit(checkout, ['rev-parse', '--verify', '--quiet', `refs/heads/${job.branch}`])).stdout.toString('utf8').trim();
    if (tip === '') return undefined;
    return job.state === 'handed_over' ? (await this.#handedOverPush(job, checkout, tip)).commit : tip;
  }

  #prepareApprovedPush(job: Job, commit: string, approval: PushApproval | undefined): void {
    checkPushApproval(job, commit, approval);
  }

  #checkOrigin(job: Job, delivery: PushDelivery | undefined): void {
    if (delivery !== undefined && (job.created_at !== delivery.job.created_at || job.iteration !== delivery.job.iteration)) {
      throw new FactoryError('invalid_state', `The push of ${job.workspace}/${job.ticket} was asked for iteration ${delivery.job.iteration} of the job created at ${delivery.job.created_at}; the job is now iteration ${job.iteration} of ${job.created_at}.`);
    }
  }

  // Hold the operation lock to keep new requests out while the runner drains.
  // Require the runner to exit and its request queue to empty so a push can write the job safely.
  // Advisory screenshot judgements do not block delivery.
  async settled(workspaceName: string, ticket: string): Promise<void> {
    if (!(await this.#runner.serveRunners().settled(workspaceName, ticket))) {
      throw new FactoryError('runner_active', `The runner of ${workspaceName}/${ticket} is running a request (sf say or a fix); wait for the job to wait for you again.`);
    }
  }

  #approvable(job: Job): boolean {
    return job.state === 'ready_for_human_review' || job.state === 'handed_over' || (job.state === 'needs_human' && job.prepared_commit !== null);
  }

  #checkApprovable(job: Job, command: string): void {
    refuseOldRun(job);
    if (job.handover !== undefined && job.handover.step !== null) throw cutOffError(job, job.handover.step);
    refuseDesignHold(job);
    if (!this.#approvable(job)) throw new FactoryError('invalid_state', `${command} needs ready_for_human_review (the branch prepared at Clean); the job is ${job.state}.`);
  }

  async #checkBuildsOnMerged(job: Job, checkout: string): Promise<void> {
    const buildsOn = job.builds_on;
    const refusal = buildsOn === null ? undefined : !(await ticketMerged(this.#store.jobs, { workspace: job.workspace, ticket: buildsOn }, checkout)) ? notMerged(job.ticket, buildsOn) : sitsOnPart(job) ? notMoved(job.ticket, buildsOn, job.base) : undefined;
    if (refusal !== undefined) throw refusal;
  }

  // Hold the operation lock. Open the request after the push but before notifying, so the
  // notification can include its link. If opening fails, report that error with the pushed state.
  async #approve(job: Job, workspace: Workspace, asIs: boolean, open?: { forge: Forge; content: MrContent }, supplied?: DeliveryAttempt, landingId?: string, approval?: PushApproval): Promise<MrOutcome> {
    const { workspace: workspaceName, ticket } = job;
    const checkout = workspace.workCheckout;
    await this.#checkBuildsOnMerged(job, checkout);
    const tipResult = await runGit(checkout, ['rev-parse', '--verify', '--quiet', `refs/heads/${job.branch}`]);
    const tip = tipResult.stdout.toString('utf8').trim();
    if (tipResult.code !== 0 || tip === '') throw new FactoryError('branch_missing', `The branch ${job.branch} no longer exists in the checkout.`);
    const plan = job.state === 'handed_over' ? await this.#handedOverPush(job, checkout, tip) : { commit: tip, source: undefined, message: undefined };
    checkPushOids(job, plan.commit);
    if (job.state !== 'handed_over' && tip !== job.prepared_commit && !asIs) {
      throw new FactoryError('branch_changed', `The tip of ${job.branch} is ${tip.slice(0, 12)}, not the prepared ${(job.prepared_commit ?? '').slice(0, 12)}: it was edited by hand. Approve with --as-is to push it as it is.`);
    }
    this.#prepareApprovedPush(job, plan.commit, approval);
    // Even --as-is must match the exact commit in the design proof when proof is required.
    await checkDelivered(this.#store.jobs, job, plan.commit, checkout);
    // Skip the factory's draft validation when sending the user's own commits after handover.
    if (!(job.state === 'handed_over' && plan.source === undefined)) {
      await this.#screen.checkMrText(job, workspace, checkout, job.state === 'handed_over' ? job.handover!.saved : job.prepared_commit);
    }
    await this.#checkGuard(job, workspace, plan.commit);
    await checkContinuesOpen(job, async () => open?.forge ?? this.#forge(job, workspace));
    const recovered = await landsRecovered(this.#workflowPorts(), job, landingId);
    await checkRecoveryPush({ forge: async () => open?.forge ?? this.#forge(job, workspace), gitLocked: (work) => this.#locks.gitLocked(workspaceName, work) }, job, checkout, plan.commit, recovered);
    // Push by OID so a moved ref cannot substitute an unchecked commit. Verify any handover
    // saved ref under the Git lock. Record a push result only once sending begins, before
    // changing the job or opening a merge request.
    let attempt = supplied;
    let sending = false;
    let pushFailure: Awaited<ReturnType<typeof pushBranch>>;
    try {
      pushFailure = await this.#locks.gitLocked(workspaceName, async () => {
        if (plan.source !== undefined) await checkSavedCommit(checkout, plan.source, plan.commit);
        attempt ??= openAttempt();
        sending = true;
        return pushBranch(checkout, pushedBranch(job), job.base, plan.commit);
      });
    } catch (error) {
      if (sending && attempt !== undefined) {
        await settleDelivery(this.#store.jobs, job, 'push', attempt, { status: 'fail', reason: 'push failed' });
      }
      throw error;
    }
    await settleDelivery(this.#store.jobs, job, 'push', attempt!, pushOutcome(pushFailure));
    if (pushFailure !== undefined) {
      if (job.state === 'handed_over') {
        const kept: Job = { ...job, error: pushFailure };
        await this.#store.jobs.write(kept);
        this.#notice.announce(kept, []);
        return { state: kept.state, branch: kept.branch, error: pushFailure };
      }
      const next = await this.#store.transition(job, 'needs_human', 'push', pushFailure);
      return { state: next.state, branch: next.branch, error: pushFailure };
    }
    let message = plan.message;
    let after: Job = job;
    if (job.state === 'handed_over') {
      const handover = job.handover!;
      if (plan.source !== undefined) {
        const changed = await this.#locks.gitLocked(workspaceName, () => settleAfterPush(checkout, handover));
        message = `Pushed the factory's commit ${handover.saved.slice(0, 12)}.${changed !== undefined && changed > 0 ? ` Your uncommitted changes (${changed} files) were not pushed.` : ''}`;
      }
      after = await this.#peers.handover.leaveCheckout(job, workspace, true);
    } else if (job.worktree !== null) {
      const worktree = job.worktree;
      const failure = await this.#locks.gitLocked(workspaceName, () => removeWorktree(checkout, worktree));
      if (failure === undefined) {
        after = { ...job, worktree: null };
      } else {
        await this.#peers.handover.handoverNote(job, `The worktree could not be removed after the push: ${failure}`);
      }
    }
    const mrText = (await this.#store.jobs.readMrText(workspaceName, ticket)) ?? '';
    const { title } = mrMessage(mrText);
    const url = await originUrl(checkout);
    const link = url === undefined ? undefined : mergeRequestLink(url, job.base, pushedBranch(job));
    let opened: (JobMr & { reused: boolean }) | undefined;
    let failure: { code: string; message: string } | undefined;
    if (open !== undefined) {
      try {
        // A recovery push updates the existing request and must never create a replacement.
        opened = recovered ? await recoveryRequest(open.forge, job) : await this.#openMr(job, open.forge, open.content);
      } catch (error) {
        failure = mrFailure(error);
      }
    }
    const mr = opened === undefined ? job.mr : { host: opened.host, number: opened.number, url: opened.url, state: opened.state };
    const lines = [title, ...(opened !== undefined ? [`Merge request #${opened.number}: ${opened.url}`] : link !== undefined ? [link] : [])];
    const { landing_recovery: _recovered, ...settled } = after;
    const pushed = await this.#store.transition({ ...settled, prepared_commit: plan.commit, mr }, 'pushed', 'push', undefined, lines, landingId === undefined ? undefined : { by: 'rule', note: 'auto_land: push' });
    if (opened !== undefined) {
      await this.#mrEvent(pushed, opened.reused ? 'reused' : 'created', landingId);
    }
    await endSession(this.#sessions.live, `${workspaceName}/${ticket}`);
    console.log(`${job.workspace}/${job.ticket}: pushed ${pushedBranch(job)}\n  ${title}${link !== undefined ? `\n  ${link}` : ''}`);
    return {
      state: pushed.state, branch: pushed.branch, ...(title !== '' ? { title } : {}), ...(link !== undefined ? { link } : {}),
      ...(opened !== undefined ? { mr: opened } : {}), ...(failure !== undefined ? { error: failure } : {}), ...(message !== undefined ? { message } : {}),
    };
  }

  // If the branch still points to the handover base, its prepared changes are in the saved commit.
  async #handedOverPush(job: Job, checkout: string, tip: string): Promise<{ commit: string; source: string | undefined; message: string | undefined }> {
    const handover = this.#peers.handover.checkHandedOverJob(job, 'approve');
    if (tip === handover.base) {
      return { commit: handover.saved, source: savedRef(job.ticket), message: undefined };
    }
    if (await isAncestor(checkout, handover.base, tip)) {
      return { commit: tip, source: undefined, message: `Pushed your commit ${tip.slice(0, 12)} (${await subjectOf(checkout, tip)}).` };
    }
    throw new FactoryError('branch_changed', `The tip of ${job.branch} does not descend from the job's base ${handover.base.slice(0, 12)}; push it yourself or take it back.`);
  }

  async mrContent(job: Job): Promise<MrContent> {
    const text = await this.#store.jobs.readMrText(job.workspace, job.ticket);
    if (text === undefined || text.trim() === '') {
      throw new FactoryError('mr_text_missing', `The job ${job.workspace}/${job.ticket} has no MR text to open a merge request with.`);
    }
    return mrMessage(text);
  }

  async #forge(job: Job, workspace?: Workspace): Promise<Forge> {
    const checkout = (workspace ?? (await this.#settings.resolve(job.workspace))).workCheckout;
    const forge = forgeFor(await originUrl(checkout), this.#settings.config.forge);
    if (job.mr !== null && job.mr.host !== forge.kind) {
      throw new FactoryError('mr_host_changed', `The merge request #${job.mr.number} is on ${job.mr.host}, but the checkout's origin is now on ${forge.kind}.`);
    }
    return forge;
  }

  async #openMr(job: Job, forge: Forge, content: MrContent): Promise<JobMr & { reused: boolean }> {
    const opened = await forge.open({ branch: pushedBranch(job), base: job.base, title: content.title, body: content.body });
    return { host: forge.kind, number: opened.number, url: opened.url, state: opened.state, reused: opened.reused };
  }

  #mrEvent(job: Job, action: MrAction, landingId?: string): Promise<void> {
    return writeMrEvent(landingId === undefined ? this.#store : landingStore(this.#store, landingId), job, action);
  }

  // Check host support and token presence before a combined push. Approval can come from the
  // user or from automatic landing under their standing delegation.
  createMergeRequest(workspaceName: string, ticket: string, delivery?: PushDelivery, landingId?: string, given?: PushApproval): Promise<MrOutcome> {
    const approval = delivery?.approval ?? given;
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      await checkLandingFence(this.#settings.config.stateDir, workspaceName, ticket, landingId);
      if (this.#approvable(await this.#store.job(workspaceName, ticket))) {
        await this.settled(workspaceName, ticket);
      }
      const job = await this.#store.job(workspaceName, ticket);
      refuseOldRun(job);
      const landed = await takeUpLanding(this.#settings, job, landingId, (at) => this.#forge(at));
      if (landed !== undefined) return landed;
      this.#checkOrigin(job, delivery);
      const combined = this.#approvable(job);
      if (combined) {
        this.#checkApprovable(job, 'sf mr create');
      }
      if (!(job.state === 'pushed' || combined)) {
        throw new FactoryError('invalid_state', `sf mr create needs pushed, or ready_for_human_review (approve, then the merge request); the job is ${job.state}.`);
      }
      if (job.mr?.state === 'merged' && !(combined && recoversOnWorkflow(job))) {
        throw new FactoryError('invalid_state', `The merge request #${job.mr.number} of ${workspaceName}/${ticket} is already merged.`);
      }
      const workspace = await this.#settings.resolve(workspaceName);
      if (combined) {
        await this.#checkBuildsOnMerged(job, workspace.workCheckout);
      }
      const forge = await this.#forge(job, workspace);
      const content = await this.mrContent(job);
      if (combined) {
        return this.#guardedPush(job, workspace, { kind: 'create_mr' }, approval, delivery?.attempt, (attempt) => this.#approve(job, workspace, false, { forge, content }, attempt, landingId, approval));
      }
      await this.#checkGuard(job, workspace, undefined);
      const opened = await this.#openMr(job, forge, content);
      const next: Job = { ...job, mr: { host: opened.host, number: opened.number, url: opened.url, state: opened.state } };
      await this.#store.jobs.write(next);
      await this.#mrEvent(next, opened.reused ? 'reused' : 'created', landingId);
      this.#notice.announce(next, [content.title, `Merge request #${opened.number}: ${opened.url}`]);
      return { state: next.state, branch: next.branch, title: content.title, mr: opened };
    });
  }

  mergeRequestView(workspaceName: string, ticket: string): Promise<MrView | undefined> {
    return this.#screen.mergeRequestView(workspaceName, ticket);
  }

  saveMr(workspaceName: string, ticket: string, input: MrInput): Promise<MrSaved> {
    return this.#screen.saveMr(workspaceName, ticket, input);
  }

  resetMr(workspaceName: string, ticket: string): Promise<MrSaved> {
    return this.#screen.resetMr(workspaceName, ticket);
  }

  // Automatic landing merges only the commit it selected. The check observer reports its
  // outcome without deciding whether the merge goes ahead. beforeMerge can still refuse it: it
  // runs under the operation lock, after the check and right before the host merges.
  mergeMergeRequest(workspaceName: string, ticket: string, landing?: { id: string; sha: string; onOutcome?: (observed: MergeCheckObservation) => void; beforeMerge?: () => Promise<void> }): Promise<{ state: JobState; branch: string; mr: JobMr; remote_branch: RemoteBranch }> {
    return this.#mergeChecks.merge(workspaceName, ticket, async (job) => {
      await checkLandingFence(this.#settings.config.stateDir, workspaceName, ticket, landing?.id);
      refuseOldRun(job);
      checkLandingHead(landing, job.prepared_commit, `The prepared commit of ${workspaceName}/${ticket}`);
      return this.#forge(job);
    }, async (job, forge, head) => {
      checkLandingHead(landing, head ?? landing?.sha ?? null, `The head the merge check tested (${head})`);
      // Recheck the recovered MR because its target may have changed during the merge check.
      if (landing !== undefined && (await landsRecovered(this.#workflowPorts(), job, landing.id))) await recoveryRequest(forge, job);
      await landing?.beforeMerge?.();
      return landMergeRequest({ store: landing === undefined ? this.#store : landingStore(this.#store, landing.id), notice: this.#notice }, job, forge, landing?.sha ?? head);
    }, landing?.onOutcome !== undefined ? { onOutcome: landing.onOutcome } : {});
  }

  mergeRequestStatus(workspaceName: string, ticket: string): Promise<MrStatusOutcome> {
    return this.#hostReads.status(workspaceName, ticket);
  }

  mergeRequestHost(workspaceName: string): Promise<{ host: ForgeKind | null; reason: string | null }> {
    return this.#hostReads.host(workspaceName);
  }
}
