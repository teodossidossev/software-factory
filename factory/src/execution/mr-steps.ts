// MR preparation and the push: Clean (markClean, the commit and rebase, the conflict turn and the
// MR text turn), the Retry of a transient failure, approve (the push) and the merge request on the Git
// host. The Merge request screen is MrScreen (src/execution/mr-screen.ts), its test and e2e steps are
// TestStep (src/execution/test-step.ts) and E2eStep (src/execution/e2e-step.ts).
import type { FileHandle } from 'node:fs/promises';
import { VisualStep, type VisualStepOptions } from './workflow-visual.js';
import { checkBranchCommit, checkDelivered, DESIGN_PROOF_REQUIRED, DesignReviewStep, ownContinue, provedMove, refuseDesignHold, resumeHeldReview, reviewedTreeOf } from './workflow-design-proof.js';
import type { GateAnswer } from './workflow-dispatch-steps.js';
import { MOVE_STATES, notMerged, notMoved, sitsOnPart } from '../builds-on.js';
import { FactoryError } from '../errors.js';
import { type Forge, type ForgeKind, forgeFor } from '../forge.js';
import { runGit } from '../git.js';
import type { GuardTerm } from '../guard.js';
import { checkBranchFree, isAncestor, savedRef, settleAfterPush, subjectOf } from '../handoff.js';
import { type Job, type JobMr, type JobState, now } from '../jobs.js';
import { checkContinuesOpen, pushedBranch, targetBranch } from '../continues.js';
import { abortRebase, continueRebase, MAX_UNREVIEWED_PATHS, mergeRequestLink, mrMessage, originUrl, pushBranch, rebaseOnto, rebaseInProgress, resolveTarget, unmergedPaths, unreviewedAgainMessage, unreviewedNote } from '../mr.js';
import { type MergeCheckObservation, MergeChecks } from '../merge-check.js';
import { buildPatch, notificationLine } from '../patch.js';
import { conflictPrompt } from '../prompts.js';
import { DENIED_TOOLS } from '../rules.js';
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
import { cutOffError, MR_RETRY_CODES, mrFailure } from './errors.js';
import { lastReviewNotStarted, lastReviewStop, removeLastReview } from './last-review-step.js';
import { exists, type Live } from './shared.js';
import { journaledChoice, journaledLaunch, planLaunch, savedChoice } from './continuation-journal.js';
import { hasStagedFix } from '../fix-history.js';
import { TestStep } from './test-step.js';
import { E2eStep } from './e2e-step.js';
import { DashboardScreenshotsStep } from './dashboard-screenshots-step.js';
import { capturedSince, DASHBOARD_SCREENSHOTS_MISSING, missingMessage, screenshotsReady } from '../dashboard-screenshots.js';
import { continueCommandChecks, FLOOR_UNMET, interruptedChecks, preparationStale, staleCheck } from './workflow-command-adapters.js';
import { checkSavedCommit, commitEffect, type DeliveryAttempt, openAttempt, type PushApproval, type PushDelivery, pushOutcome, type PushRequest, recordedContinue, recoveryCommitEffect, settleDelivery } from './delivery-effects.js';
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
import { checkpointStore, pinGuardFix } from './workflow-dispatch-recovery.js';
import { jobEngine, runEngine } from './workflow-dispatch.js';
import { moveGoesOn } from './workflow-command.js';
import { admittedLaunch, launchOrStop } from './workflow-stock-launch.js'; // the budget admission of the command checks and the MR text turn
import { settledBeforeStop } from './workflow-budget.js';
import { checkPushOids, readyStep } from './workflow-dispatch-adapters.js';
import { commitConflictIdle, conflictFailure, enterReview, workflowConflictOwned } from './workflow-commit-conflict.js';
import { backToBase, CONFLICT_TITLE, conflictAt, conflictFixContent, metAtCommit, whyItStays } from './onto-target.js';
import { refuseConflictHold } from '../turn-admission.js';
import { MrScreen } from './mr-screen.js';

// What MrPart calls of the other parts (their methods in mr-peers.ts); visual: the screenshot judgement's session (a test's), else Codex.
export interface MrPeers {
  readonly control: MrControl;
  readonly handover: MrHandover;
  readonly reviews: MrReviews;
  readonly start: MrStart;
  readonly status: MrStatus;
  readonly turns: MrTurns; readonly visual?: VisualStepOptions;
}

// The stop of a conflict at Commit whose worktree may not go onto the target; the files and the reason bounded, so the advice stays.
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
  // The parts it calls (src/execution.ts wires them).
  readonly #peers: MrPeers;
  readonly #mergeChecks: MergeChecks;
  readonly #hostReads: MrHostReads;
  // MR preparation's test step (src/execution/test-step.ts) and e2e step (src/execution/e2e-step.ts).
  readonly #tests: TestStep;
  readonly #e2e: E2eStep;
  // MR preparation's dashboard screenshots step, after the checks (src/execution/dashboard-screenshots-step.ts).
  readonly #screens: DashboardScreenshotsStep;
  // MR preparation's MR text step (src/execution/mr-text-step.ts): its turn, its draft, its attempts.
  readonly #mrText: MrTextStep;
  // The paired screenshots after the last review (src/execution/workflow-visual.ts), and the Design review (workflow-design-proof.ts).
  readonly #visual: VisualStep; readonly #design: DesignReviewStep; readonly #limit: MrLimit; // the usage limit's park and replay of a classic MR preparation (src/execution/mr-limit.ts)
  // The Merge request screen (src/execution/mr-screen.ts).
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
    this.#limit = new MrLimit({ store, locks, sessions, settings, stop, mrText: this.#mrText, control: () => this.#peers.control, session: (job, at) => this.#peers.turns.session(job, at), ready: (job, cwd, at, text) => this.#ready(job, cwd, at, text), moved: (job, at, cwd) => this.#moved(job, at, cwd) });
    this.#screen = new MrScreen(store, locks, settings, { settled: (workspace, ticket) => this.settled(workspace, ticket), commitToSend: (job, checkout, request) => this.#commitToSend(job, checkout, request), mergeRequestHost: (workspace) => this.mergeRequestHost(workspace) });
  }

  // The end of a turn of MR preparation (mark_clean). After the MR text turn: validate the text,
  // then the factory commits and rebases in the worktree. A rebase that stops on conflicts is a Fix
  // on the target for a run on the workflow engine (#conflictFix); for any other it stays in
  // progress for one conflict turn, whose end comes back here (conflictIdle). Ready: record
  // the branch tip, remove the worktree and hand the job to the user. A worktree that no longer
  // matches the reviewed iteration's commit_tree is not committed and goes back to review, or,
  // the second time in a row, stops the job for the user. visual: the paired screenshots' gate let the job go on (VisualStep): the draft validated again, then its commit.
  async mrIdle(job: Job, live: Live, outcome: IdleOutcome, visual?: GateAnswer): Promise<void> {
    const cwd = live.cwd;
    // The job as last written: with mr_conflict_turn once the conflict turn is under way; used: the session's workspace with what the checks below read from the registry now, for a stop's decision row.
    let current = job, used: Workspace = { ...live.workspace };
    const needsHuman = async (code: string, message: string): Promise<Job> => {
      // from: preparing_mr (#idle calls mrIdle only then)
      return this.#store.transition(current, 'needs_human', 'mr_turn_end', { code, message }, undefined, { workspace: used });
    };
    try {
      // A workflow run's conflict at Commit ends there even when Git no longer shows the rebase (workflow-commit-conflict.ts).
      if ((await rebaseInProgress(cwd)) || (await workflowConflictOwned(this.#workflowPorts(), job))) {
        await this.conflictIdle(job, live, outcome);
        return;
      }
      // Each stop before the draft's validation settles its send first. A guarded launch's hold settles as a human stop (no failure counted) with its own pair; a stale one publishes nothing.
      // A usage limit parks the job first, on either engine (mr-limit.ts).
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
      // No last review's check, MR text gate or commit without a complete, readable capture of a dashboard change.
      const shots = await screenshotsReady(this.#store.jobs, job, await this.#settings.resolve(job.workspace).catch(() => live.workspace));
      if (shots.eligible && shots.capture === undefined) {
        await this.#mrText.settle(job, HUMAN_STOP);
        await needsHuman(DASHBOARD_SCREENSHOTS_MISSING, missingMessage(job.iteration, 'no complete, readable set of them is published.'));
        return;
      }
      // No commit without a successful last review where the job has one (lastReviewSkills: its recorded list, else the key as #ready reads the workspace), but after a move's conflict turn.
      used.lastReviewSkill = (await this.#settings.resolve(job.workspace).catch(() => live.workspace)).lastReviewSkill;
      const follows = await lastReviewSkills(this.#settings.config.stateDir, this.#store.jobs.eventsPath(job.workspace, job.ticket), used.lastReviewSkill);
      const unreviewed = await lastReviewStop(this.#store.jobs, job, follows, this.#settings.engine);
      if (unreviewed !== undefined) {
        await this.#mrText.settle(job, HUMAN_STOP);
        await needsHuman('last_review_failed', unreviewed);
        return;
      }
      // The guard's terms, before anything quotes the MR text: an invalid title is masked.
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
      const product = (used.product = (await this.#settings.resolve(job.workspace).catch(() => live.workspace)).product) === true; // as the registry holds it now
      // The draft, settled: invalid, sent back to the turn for new text, refused by the guard, or the text to commit.
      const draft = await this.#mrText.validate(job, live, terms, product);
      if (draft.kind === 'rewrite') return;
      if (draft.kind !== 'valid') { // a workflow run's finished drafts settled first (settledBeforeStop): past the cap its budget stop is the stop
        await ((await settledBeforeStop(this.#workflowPorts(), job)) ? undefined : needsHuman(draft.kind === 'invalid' ? draft.code : 'guard_hit', draft.message));
        return;
      }
      const { factoryText, userText, saved, usersOwn } = draft;
      const mrText = { text: draft.text };
      const targetCommit = job.target_commit!;
      const reviewedTree = await reviewedTreeOf(this.#store.jobs, job);
      // A workflow job's gate: the MR text settled, the last review, the quality floor and the last review's triage (a hold while its comments wait for a decision) checked, the commit's attempt begun: the commit runs only at that guarded destination. At an eligible last review not run yet (wait) the review starts and MR preparation waits for its end (mrIdle again); one that cannot start is a stop.
      const gated = visual ?? (await this.#settings.steps?.gate(job, 'mr_text', { status: 'pass' }, { expect: ['last_review_triage', 'commit'] }));
      if (gated?.go === false && gated.wait === 'visual') { // the paired screenshots' attempt begun: captured outside the lock, then the visual gate and this delivery
        return this.#visual.start(gated.job, live.workspace, gated.attempt!, (held, answer) => this.mrIdle(held, live, outcome, answer));
      }
      // The Design review's attempt begun (at either gate): run outside the lock, then the MR text's gate settles it and goes on.
      if (gated?.go === false && gated.wait === 'design_review') return await this.#design.start(gated.job, gated.attempt!, (held) => this.mrIdle(held, live, outcome), () => this.#mrText.settle(job, HUMAN_STOP));
      if (gated?.go === false) {
        const notStarted = lastReviewNotStarted(job.iteration, await lastReviewHasSkill(follows, this.#store.jobs.dir(job.workspace, job.ticket)));
        await (gated.wait !== 'last_review' ? this.#mrText.settle(job, HUMAN_STOP) : (await this.#peers.reviews.holdsMr?.(gated.job, (held) => this.mrIdle(held, live, outcome), true, gated.attempt?.startedAt ?? '')) ? undefined : needsHuman('mr_failed', notStarted));
        return;
      }
      const commitInput = { baseCommit: job.base_commit!, targetCommit, mrText: mrText.text, onlyOwn: job.builds_on !== null, ...(reviewedTree !== undefined ? { reviewedTree } : {}) };
      // The first push's commit and rebase; a recovered pushed branch's one Clean commit on top of its merge.
      const commit = (current: Job, at: string, input: typeof commitInput, given?: DeliveryAttempt): ReturnType<typeof commitEffect> => (current.landing_recovery === undefined
        ? commitEffect(this.#store.jobs, this.#locks, current, at, input, given)
        : recoveryCommitEffect(this.#store.jobs, this.#locks, current, at, { parent: current.landing_recovery.fix_parent_sha ?? '', mrText: input.mrText, reviewedTree: input.reviewedTree }, given));
      // A workflow claim's commit runs as its guarded builtin (runLiveBuiltin): a refusal stops the job at its own stop, a stale attempt publishes nothing.
      const guarded = await runLiveBuiltin(this.#workflowPorts(), job, 'commit', { commit: (current, { cwd: at, ...input }, given) => commit(current, at, input, given) }, { input: { cwd, ...commitInput }, ...(gated?.attempt !== undefined ? { attempt: gated.attempt } : {}) });
      if (guarded.kind === 'refused' || guarded.kind === 'stale' || guarded.kind === 'cancelled') {
        await (guarded.kind === 'refused' ? builtinStop(this.#workflowPorts(), job, guarded).then((stop) => needsHuman(stop.code, stop.message)) : this.#mrText.settle(job, HUMAN_STOP));
        return;
      }
      const prepared = guarded.kind === 'done' ? (guarded.value as Awaited<ReturnType<typeof commitEffect>>) : await commit(job, cwd, commitInput, gated?.attempt);
      // A workflow run's conflict is a Fix on the target (#conflictFix), whose entry ends Commit's attempt; any other commit that did not succeed ends its step here, and its classic outcome below stands.
      if (prepared.kind === 'conflict' && (await this.#settings.steps?.takesGuardFix?.(job)) === true) {
        await this.#conflictFix(job, live, used);
        return;
      }
      if ((prepared.kind !== 'ready' ? await this.#settings.steps?.gate(job, 'commit', { status: prepared.kind === 'failed' ? 'fail' : 'needs_human' }) : undefined)?.go === false) return; // its stop published: no turn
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
        // The user's text as committed, with its ### Checks.
        if (usersOwn && userText !== saved) await this.#store.jobs.writeMrText(job.workspace, job.ticket, userText);
        await this.#store.jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type: 'mr_edited', action: 'factory_new' });
      } else {
        await this.#store.jobs.writeMrText(job.workspace, job.ticket, factoryText);
        await this.#store.jobs.removeMrFactoryText(job.workspace, job.ticket);
      }
      if (prepared.kind === 'conflict') {
        // The classic conflict turn: the job stays preparing_mr while the Implementer resolves the conflicts.
        const targetRef = live.mr?.targetRef ?? job.base;
        live.mr = { targetRef, conflicts: prepared.files, origin: 'mr' };
        // From here a stop may leave a resolution no reviewer saw: no Retry.
        current = { ...job, mr_conflict_turn: true };
        await this.#store.jobs.write(current);
        live.session.send(conflictPrompt({ ticket: job.ticket, targetRef, targetCommit, files: prepared.files }), DENIED_TOOLS);
        return;
      }
      await this.#ready(job, live.cwd, live.workspace, mrText.text);
    } catch (error) {
      console.error(error);
      if (await conflictFailure(this.#workflowPorts(), job).catch(() => false)) return; // a workflow conflict's record left: its recovery stop; a newer durable state kept
      // A send not settled yet stops for the user with the job.
      await this.#mrText.settle(job, HUMAN_STOP).catch((settleError: unknown) => console.error(settleError));
      await needsHuman('mr_failed', `MR preparation failed inside the factory: ${(error as Error).message}`.slice(0, 1000));
    }
  }

  // A conflict that Commit's rebase stopped on, on a run of the workflow engine: the rebase aborted, the reviewed change back on
  // its base (backToBase), the merge as Git writes it (conflictAt), then the Fix `Conflict`, as the tests step sends it: its
  // entry ends Commit's attempt, its turn starts on the target. Where the worktree may not go there (whyItStays) the job stops
  // with the reason. Each step takes the Git lock by itself. It never throws: an error stops the job, whose Retry commits again
  // or goes on with the saved Fix; written on the job as saved then (fix may have saved a new base), and only while that still
  // prepares its MR. used: mrIdle's, the stop's decision row.
  async #conflictFix(job: Job, live: Live, used: Workspace): Promise<void> {
    const { workspace: name, ticket } = job;
    const ports = { store: this.#store, settings: this.#settings, locks: this.#locks };
    const into = { ref: sitsOnPart(job) ? job.builds_on! : live.mr?.targetRef ?? job.base, commit: job.target_commit!, base: job.base_commit! };
    try {
      const change = await backToBase(ports, job);
      // Only a part's rebase is --onto: without its base, what the ticket below changed would conflict too.
      const merge = { checkout: live.workspace.workCheckout, gitLocked: <T>(work: () => Promise<T>): Promise<T> => this.#locks.gitLocked(name, work), signal: new AbortController().signal };
      const { onto, said } = await conflictAt(merge, into, change, job.builds_on === null ? undefined : into.base);
      const stays = await whyItStays(ports, job, into, onto.tree);
      if (stays === undefined) {
        const { commit_tree: reviewed } = await this.#store.jobs.readMeta(name, ticket, job.iteration); // recorded: change has that tree
        await this.#peers.turns.fix(job, conflictFixContent(into, reviewed!, said, metAtCommit(into)), { title: CONFLICT_TITLE, fromTests: true, onto }, { by: 'rule' });
        return; // neither the session nor job is current from here
      }
      if ((await this.#settings.steps?.gate(job, 'commit', { status: 'needs_human' }))?.go === false) return; // its stop published
      // from: preparing_mr (mrIdle)
      await this.#store.transition(job, 'needs_human', 'mr_turn_end', { code: 'mr_conflict', message: conflictStays(job, into, onto.files ?? [], stays) }, undefined, { workspace: used });
    } catch (error) {
      console.error(error);
      const message = `MR preparation failed inside the factory: ${error instanceof Error ? error.message : String(error)}`.slice(0, 1000);
      try {
        const current = await this.#store.jobs.read(name, ticket);
        if (current?.created_at !== job.created_at || current.state !== 'preparing_mr') return;
        // from: preparing_mr (the line above)
        await this.#store.transition(current, 'needs_human', 'mr_turn_end', { code: 'mr_failed', message }, undefined, { workspace: used });
      } catch (stopError) {
        console.error(stopError);
      }
    }
  }

  get judgements(): Pick<VisualStep, 'judging' | 'cancelJudgement' | 'cancelJudgements' | 'drainJudgements'> { return this.#visual; } // the advisory judgements (VisualStep's handles): liveness, cancellation
  // The job's MR text send not settled yet ends as a human stop (the session retires: abort, pause, reset, the runner's stop). Only under the operation lock.
  cancelMrText(workspaceName: string, ticket: string): Promise<void> {
    return this.#mrText.cancel(workspaceName, ticket);
  }

  // The end of the conflict turn: a failed turn, a file still holding a conflict marker or a failing continue aborts the rebase (mr_conflict); a failing continue
  // first saves the resolved worktree as conflict-resolution.diff of the last published iteration. After a continue the change is no longer the reviewed one: it
  // goes back to review against the target, same worktree (the continue recorded: recordedContinue). Also the end of a working turn (from #idle) after a stop left the rebase in progress.
  async conflictIdle(job: Job, live: Live, outcome: IdleOutcome): Promise<void> {
    const cwd = live.cwd;
    const files = live.mr?.conflicts ?? (await unmergedPaths(cwd));
    const targetRef = live.mr?.targetRef ?? job.base;
    const targetCommit = job.target_commit!;
    const origin = live.mr?.origin;
    live.mr = { targetRef };
    // Commit's conflict turn of a workflow run ends on the workflow engine (workflow-commit-conflict.ts).
    if (await commitConflictIdle({ ports: this.#workflowPorts(), publish: (...args) => this.#peers.turns.publish(...args), startReview: (next) => this.#peers.reviews.startReview(next) }, job, live, outcome)) return;
    // A classic job's usage limit: the rebase aborted, the job parked (mr-limit.ts).
    if (await this.#limit.conflictIdle(job, live, outcome, origin, targetRef)) return;
    if (!outcome.ok) {
      await this.#locks.gitLocked(job.workspace, () => abortRebase(cwd));
      const message = `The rebase had conflicts in ${files.join(', ')}; the conflict turn failed (${outcome.code}: ${outcome.message}). The rebase was aborted.`;
      // A guarded launch's hold keeps its own pair once the rebase is aborted, its changes gone, so its Go on or Retry prepares the MR (rebase and conflict turn) again (agent-holds.ts); a stale one publishes nothing.
      const held = outcome.hold === undefined ? { code: 'mr_conflict', message: message.slice(0, 1000) } : await heldError({ store: this.#store, locks: this.#locks, settings: this.#settings }, job, outcome.hold);
      // from: preparing_mr (mrIdle, from #idle), working (#idle)
      await (held === undefined ? undefined : this.#store.transition(outcome.hold === undefined ? job : { ...job, mr_conflict_turn: false }, 'needs_human', 'mr_turn_end', held));
      return;
    }
    // A continue that fails keeps the resolution next to the iteration being rebased.
    const save = (write: (handle: FileHandle) => Promise<void>): Promise<string> => this.#store.jobs.writeConflictResolution(job.workspace, job.ticket, job.iteration, write);
    const failure = await recordedContinue(this.#store.jobs, job, files, await this.#locks.gitLocked(job.workspace, () => ownContinue(this.#store.jobs, job, cwd, () => continueRebase(cwd, { files, targetCommit, save }))));
    if (failure !== undefined) {
      // from: preparing_mr (mrIdle, from #idle), working (#idle)
      await this.#store.transition(job, 'needs_human', 'mr_turn_end', failure);
      return;
    }
    // The resolution goes back to review with this transition: the conflict turn's window ends,
    // so a later stop of MR preparation after a clean verdict on it may be retried.
    const rebased: Job = { ...job, base_commit: targetCommit, target_commit: targetCommit, mr_conflict_turn: false };
    const note = `## MR preparation\n\nThe rebase onto ${targetRef} (${targetCommit}) had conflicts in ${files.join(', ')}, resolved by the Implementer. The Patch is now against the target.`;
    const { job: published, changes } = await this.#peers.turns.publish(rebased, live, outcome, await buildPatch(cwd, targetCommit), [note]);
    // from: preparing_mr (mrIdle, from #idle), working (#idle)
    await this.#peers.reviews.startReview(await this.#store.transition(published, 'awaiting_review', 'mr_turn_end', undefined, [notificationLine(changes)]));
  }

  // MR preparation committed nothing: the worktree no longer matches the reviewed iteration. The
  // worktree as it is goes back to review as the next iteration, against the same base, as after
  // a conflict turn; base_commit, target_commit and mr_attempts stay. When the reviewed iteration
  // was itself published here, the job stops for the user instead (unreviewed_change), with no
  // event and no new iteration (repeated, as commitEffect read the iteration's Report).
  async #unreviewed(job: Job, live: Live, outcome: Extract<IdleOutcome, { ok: true }>, paths: string[] | null, repeated: boolean): Promise<void> {
    if (repeated) {
      // from: preparing_mr (mrIdle)
      await this.#store.transition(job, 'needs_human', 'mr_turn_end', { code: 'unreviewed_change', message: unreviewedAgainMessage(job.iteration, paths).slice(0, 1000) });
      return;
    }
    const named = paths?.slice(0, MAX_UNREVIEWED_PATHS) ?? null;
    const more = paths === null ? 0 : Math.max(0, paths.length - MAX_UNREVIEWED_PATHS);
    await this.#store.jobs.appendEvent(job.workspace, job.ticket, { ts: now(), iteration: job.iteration, type: 'unreviewed_change', paths: named, more });
    const { job: published, changes } = await this.#peers.turns.publish(job, live, outcome, await buildPatch(live.cwd, job.base_commit!), [unreviewedNote(job.iteration, paths)]);
    try {
      // from: preparing_mr (mrIdle)
      const moved = await this.#store.transition(published, 'awaiting_review', 'mr_turn_end', undefined, [notificationLine(changes)]);
      await ((await enterReview(this.#workflowPorts(), moved)) ? this.#peers.reviews.startReview(moved) : undefined);
    } catch (error) {
      console.error(error);
      // A stop that fails too is reported only: mrIdle's own would write the job from before the publication.
      await this.#reviewNotReached(published, error as Error).catch((stopError: unknown) => console.error(stopError));
    }
  }

  // MR preparation's own failure stop (mr_failed) of an unreviewed change once it is published, never made on the job from
  // before: its iteration stays, and with it a quick fix's judgement (quick-fix-step.ts). From the job as job.json holds
  // it, or as published when its state change was not written; one stopped or moved on since keeps its state. No Retry, as
  // after a conflict turn (mr_conflict_turn): no reviewer saw the change, so Go on has it reviewed.
  async #reviewNotReached(published: Job, error: Error): Promise<void> {
    const read = await this.#store.jobs.read(published.workspace, published.ticket);
    if (read?.created_at !== published.created_at || (read.state !== 'preparing_mr' && read.state !== 'awaiting_review')) return;
    const current = read.iteration === published.iteration ? read : published;
    const failure = { code: 'mr_failed', message: `MR preparation failed inside the factory: ${error.message}`.slice(0, 1000) };
    const stopped: Job = { ...current, mr_conflict_turn: true };
    if (current.state === 'preparing_mr') {
      // from: preparing_mr
      await this.#store.transition(stopped, 'needs_human', 'mr_turn_end', failure);
    } else {
      // from: awaiting_review (the guard above)
      await this.#store.transition(stopped, 'needs_human', 'verdict', failure);
    }
  }

  // The branch ready for the user's review (execution/workflow-dispatch-adapters.ts's readyStep).
  #ready(job: Job, cwd: string, workspace: Workspace, mrText: string): Promise<void> {
    return readyStep({
      store: this.#store, sessions: this.#sessions, settings: this.#settings,
      lastFiles: (current) => this.#peers.status.lastFiles(current), handOver: (ready, at, content, attempt) => this.#guardedHandOver(ready, at, content, attempt),
      ...(this.#settings.steps !== undefined ? { steps: this.#settings.steps } : {}),
    }, job, cwd, workspace, mrText);
  }

  // Clean (the deciding clean verdict): every undeclared sensitive path and every path outside the
  // Task's scope of the reviewed iteration must be acknowledged; then the target is resolved and
  // the MR text turn runs in the worktree. When it ends the factory commits and rebases (mrIdle),
  // and the job ends in ready_for_human_review with the branch in the checkout. Also the retry
  // after a failed preparation (needs_human with mr_attempts > 0).
  markClean(workspaceName: string, ticket: string, sensitive: string[] = []): Promise<{ state: JobState; iteration: number; branch: string }> {
    return this.#peers.control.request(workspaceName, ticket, { kind: 'clean', sensitive }) as Promise<{ state: JobState; iteration: number; branch: string }>;
  }

  // Whether MR preparation may start: awaiting_review, the retry after a failed preparation, or the
  // user's Accept (acceptGate, which checked the state); returns whether it is the retry.
  checkPrepareMr(job: Job, accepted = false): boolean {
    // A prepared commit means the preparation ended (a failed push): not a retry.
    const retry = !accepted && job.state === 'needs_human' && job.mr_attempts > 0 && job.worktree !== null && job.prepared_commit === null;
    if (!(job.state === 'awaiting_review' || retry || accepted)) {
      throw new FactoryError('invalid_state', `mark_clean needs awaiting_review (or needs_human after an MR preparation); the job is ${job.state}.`);
    }
    return retry;
  }

  // The user's Retry (sf retry, the dashboard's Retry): a job that a transient failure
  // stopped in MR preparation after the deciding clean verdict prepares the MR again, with no fix
  // turn, no review, no gate and no simplification pass. On mr_push_failed it is approve without
  // --as-is: the push again, in sf serve.
  async retryMr(workspaceName: string, ticket: string): Promise<MrOutcome | { state: JobState; iteration: number; branch: string }> {
    const job = await this.#store.job(workspaceName, ticket);
    if (job.state === 'needs_human' && job.error?.code === 'mr_push_failed') {
      // A workflow claim's failed push goes again only on the user's explicit approval: its Push again.
      if (job.engine === 'workflow') {
        throw new FactoryError('push_approval_required', `The failed push of ${workspaceName}/${ticket} goes again only with your approval of its commit: use Push again on the Merge request screen, or sf approve --commit ${job.prepared_commit ?? '<full OID of the prepared commit>'}.`);
      }
      return this.approve(workspaceName, ticket, false);
    }
    return this.#peers.control.request(workspaceName, ticket, { kind: 'retry' }) as Promise<{ state: JobState; iteration: number; branch: string }>;
  }

  // sf retry needs needs_human with one of MR_RETRY_CODES (or a guarded launch's hold, or the workflow's quality floor, whose Retry its route checks: WorkflowRecovery.command), the worktree, no prepared commit and no conflict turn since MR preparation began. No turn ran since: any turn leaves needs_human.
  checkRetryMr(job: Job): void {
    refuseConflictHold(job); // a hold of Commit's conflict turn: Restart or Abort only (turn-admission.ts)
    if (job.handover !== undefined && job.handover.step !== null) {
      throw cutOffError(job, job.handover.step);
    }
    const code = job.error?.code;
    const what = `the job is ${job.state}${code !== undefined ? ` (${code})` : ''}`; // A guarded launch's hold (agent-holds.ts's atHeldStep) takes a Retry too: its held step runs again (retryMrInRunner).
    if (!atHeldStep(job) && !atGuardedStop(job) && (job.state !== 'needs_human' || code === undefined || !(MR_RETRY_CODES.includes(code) || code === FLOOR_UNMET))) {
      throw new FactoryError('invalid_state', `sf retry needs needs_human after a transient MR preparation failure (${MR_RETRY_CODES.join(', ')}) or a failed push (mr_push_failed) or the workflow's quality floor (${FLOOR_UNMET}); ${what}.`);
    }
    if (job.mr_conflict_turn) {
      throw new FactoryError('invalid_state', 'The MR preparation ran a conflict turn whose changes no reviewer saw; tell the Implementer to go on (the iteration is reviewed again).');
    }
    if (job.worktree === null || job.prepared_commit !== null) {
      throw new FactoryError('invalid_state', `sf retry needs the job's worktree and no prepared commit; ${what}${job.worktree === null ? ', without a worktree' : ', with a prepared commit'}.`);
    }
  }

  // The Retry in the runner: MR preparation with the paths the clean path accepted. Those of the last iteration's Claude review, and of its gate when the gate's
  // verdict was clean (as #pickUp builds them); after a gate override, the review's alone (as acceptGate passes them), whatever its verdict. Without the Claude review
  // the last gate.json's: a clean one, or any after an override. On last_review_failed the iteration's last-review.json goes first: it runs again. At a guarded
  // launch's hold: one of MR preparation is prepared again here, any other goes on as Go on. At a review round's after hook's guarded stop
  // (agent-holds.ts's heldRoundGoOn) the Retry is its Go on too: the round runs again.
  async retryMrInRunner(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; branch: string }> {
    const held = await this.#store.jobs.read(workspaceName, ticket);
    const goOn = held !== undefined && ((atHeldStep(held) && !(await heldPreparation(this.#store.jobs, held, GO_ON_MESSAGE))) || (atGuardedStop(held) && (await heldRoundGoOn(this.#workflowPorts(), held, GO_ON_MESSAGE))));
    if (held !== undefined && goOn && this.#peers.turns.sayInRunner !== undefined) return { ...(await this.#peers.turns.sayInRunner(workspaceName, ticket, GO_ON_MESSAGE)), iteration: held.iteration, branch: held.branch };
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      const job = await this.#store.job(workspaceName, ticket);
      // A Fix saved there and cut off before its turn goes on as saved, before the held step is looked for: its entry may have left that step.
      if (atGuardedStop(job) && (await this.#stagedChecksFix(job))) {
        const { state, iteration, branch } = await this.#store.job(workspaceName, ticket);
        return { state, iteration, branch };
      }
      // At a guarded workflow stop, the guarded Retry (workflow-guarded-retry.ts) with its own checks, before any classic one:
      // the held check again, fresh, in a new attempt; MR preparation again for a builtin's, its accepted paths read then.
      if (atGuardedStop(job)) return guardedRetry({ ...this.#workflowPorts(), replay: (next, check) => this.replayPreparation(next, undefined, check), visual: (next) => this.replayVisual(next), handover: (held) => this.#handOverAgain(held) }, job, async () => this.prepareMr(job, await retryAccepted(this.#store.jobs, job), { retry: true }));
      const reviewed = await resumeHeldReview(this.#workflowPorts(), job, (next) => this.replayVisual(next)); // held before its Design review started: that review again, on the draft it has
      if (reviewed !== undefined) return reviewed;
      this.checkRetryMr(job);
      const accepted = await retryReady(this.#store.jobs, job);
      if (job.error!.code === 'last_review_failed') await removeLastReview(this.#store.jobs, job);
      const pin = await e2eRetryPin(this.#workflowPorts(), job); // an opted-in e2e Retry stays on the stored target: only a new Clean repins
      try {
        return await this.prepareMr(job, accepted, { retry: true, ...(pin !== undefined ? { pinned: pin } : {}) });
      } catch (error) {
        // A transient failure again (the fetch) stops the job again with its code, so it can be
        // retried once more; any other refusal leaves the job as it was (a pinned Retry keeps its stop, and with it its pin).
        if (error instanceof FactoryError && MR_RETRY_CODES.includes(error.code) && pin === undefined) {
          // from: needs_human (checkRetryMr)
          await this.#store.transition(job, 'needs_human', 'mr_retry', { code: error.code, message: error.message });
        }
        throw error;
      }
    });
  }

  // The Retry's own checks with no effect, in the order the Retry runs them (a batched Yes's preflight,
  // src/execution/workflow-batch-admission.ts), as retryMrInRunner takes it: at a guarded stop, a review
  // round's after hook's goes on as Go on, any other is the guarded Retry's (admitGuardedRetry, a held
  // Clean's clean verdict included); else sf serve's (checkRetryMr), then the runner's before MR
  // preparation (retryReady) and an opted-in E2E Retry's stored target (e2eRetryPin), but for a hold's
  // Retry that goes on as Go on. A refusal is the Retry's own error.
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

  // The state check of the move of a part onto its base (sf serve and the runner): a part waiting
  // for the user's review, in its worktree or in the user's checkout (MOVE_STATES), whose change
  // sits on the ticket it builds on (sitsOnPart), with no step of the hand-over cut off.
  checkMove(job: Job): void {
    if (job.handover !== undefined && job.handover.step !== null) {
      throw cutOffError(job, job.handover.step);
    }
    if (!MOVE_STATES.includes(job.state) || !sitsOnPart(job)) {
      throw new FactoryError('invalid_state', `The move onto the base needs ready_for_human_review or handed_over and a change on the part ${job.ticket} builds on; ${job.workspace}/${job.ticket} is ${job.state}${sitsOnPart(job) ? '' : ', on its base'}.`);
    }
  }

  // The move in the runner, once the ticket the part builds on is merged. The checks, the fetch and, for a part in
  // ready_for_human_review, the branch in the user's checkout come first and change nothing. On the workflow engine it is a
  // continuation (workflow-command.ts's movePart), whose decision back to Clean is applied by the first change, the job without
  // its prepared commit; then MR preparation runs again on origin/<base> (prepareMr's move). While the job names that commit,
  // its branch is held to the design proof, on the attempts' records once the decision dropped the results
  // (moveGoesOn). On the classic engine the one prepared
  // commit is replayed onto origin/<base> (`git rebase -q --onto <target> <base commit>`), without a new MR
  // text turn and without a new review: a part in handed_over is
  // taken back from the checkout as Take it back does (HandoverPart.takenBack), only while the
  // checkout is as the factory left it. Then the job is preparing_mr (move) without its prepared
  // commit; a clean rebase runs the workspace's test command on the moved worktree (the test step),
  // then #ready gives the part back; a conflict takes the conflict turn (its resolution goes back to
  // review through mrIdle and conflictIdle); any failure stops the job (needs_human, move).
  moveInRunner(workspaceName: string, ticket: string): Promise<{ state: JobState; iteration: number; branch: string }> {
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      let job = await this.#store.job(workspaceName, ticket);
      this.checkMove(job);
      const workspace = await this.#settings.resolve(workspaceName);
      const buildsOn = job.builds_on!;
      if (!(await ticketMerged(this.#store.jobs, { workspace: workspaceName, ticket: buildsOn }, workspace.workCheckout))) throw notMerged(job.ticket, buildsOn);
      // stored: the job before the take back; the checkout holds a handed-over part's branch until then.
      const stored = job;
      const handedOver = stored.state === 'handed_over';
      const onWorkflow = runEngine(this.#settings.engine ?? jobEngine, stored) === 'workflow';
      const goesOn = onWorkflow && (await moveGoesOn(this.#workflowPorts(), stored));
      if (!handedOver && (stored.worktree === null || !(await exists(stored.worktree)))) {
        throw new FactoryError('worktree_missing', `The worktree of ${workspaceName}/${ticket} is missing; sf reset the ticket and start again.`);
      }
      const target = await this.#locks.gitLocked(workspaceName, async () => {
        if (!handedOver) {
          // No move while the user's checkout holds the branch.
          await checkBranchFree(workspace.workCheckout, stored.worktree!, stored.branch, ticket);
        }
        if (!onWorkflow || stored.prepared_commit !== null) await checkBranchCommit(this.#store.jobs, stored, workspace.workCheckout, goesOn); // nor of a branch edited since its design proof
        return resolveTarget(workspace.workCheckout, targetBranch(stored));
      });
      if (onWorkflow) {
        const moving = { ...stored, prepared_commit: null };
        await (stored.prepared_commit === null ? undefined : this.#store.jobs.write(moving)); // the first change: the decision applied, Clean's attempt begun, before Clean compares its position
        return this.prepareMr(moving, [], { move: true });
      }
      job = handedOver ? await this.#peers.handover.takenBack(job, workspace, 'The move onto the base') : job;
      const cwd = job.worktree!;
      // from: ready_for_human_review, handed_over (checkMove)
      let current = await this.#store.transition({ ...job, prepared_commit: null, target_commit: target.commit, builds_on_commit: null, mr_conflict_turn: false }, 'preparing_mr', 'move');
      try {
        const moved = await this.#locks.gitLocked(workspaceName, () => provedMove(this.#store.jobs, job, cwd, target.commit, (own) => rebaseOnto(cwd, target.commit, job.base_commit!, own))); // the proof follows only this rebase of the proved commit
        if (moved.kind === 'failed') {
          // from: preparing_mr (the move)
          current = await this.#store.transition(current, 'needs_human', 'move', moved.failure);
        } else if (moved.kind === 'conflict') {
          // From here a stop may leave a resolution no reviewer saw: no Retry.
          current = { ...current, mr_conflict_turn: true };
          await this.#store.jobs.write(current);
          const session = this.#peers.turns.session(current, workspace);
          this.#sessions.live.get(`${workspaceName}/${ticket}`)!.mr = { targetRef: target.ref, conflicts: moved.files, origin: 'move' };
          session.send(conflictPrompt({ ticket, targetRef: target.ref, targetCommit: target.commit, files: moved.files }), DENIED_TOOLS);
        } else {
          current = await this.#moved(current, workspace, cwd);
        }
      } catch (error) {
        let failure: { code: string; message: string };
        if (error instanceof FactoryError) {
          failure = { code: error.code, message: error.message };
        } else {
          console.error(error);
          failure = { code: 'mr_failed', message: `Moving ${ticket} onto ${job.base} failed inside the factory: ${(error as Error).message}`.slice(0, 1000) };
        }
        const latest = await this.#store.jobs.read(workspaceName, ticket);
        if (latest === undefined || latest.state !== 'preparing_mr' || latest.created_at !== job.created_at) throw error;
        // No conflict turn ran (sending it is the last step): a rebase left in progress is aborted,
        // so the branch holds the part's commit as it was, and Retry runs MR preparation again.
        await this.#locks.gitLocked(workspaceName, () => abortRebase(cwd)).catch((abortError: unknown) => console.error(abortError));
        // from: preparing_mr (the move)
        current = await this.#store.transition({ ...latest, mr_conflict_turn: false }, 'needs_human', 'move', failure);
      }
      return { state: current.state, iteration: current.iteration, branch: current.branch };
    });
  }

  // The move's end after its clean rebase (moveInRunner, and a parked move's replay): base_commit is the target; a staged Fix, else the
  // test step on the moved worktree, then the ready step with the MR text the prepared commit carries (as the job store keeps it). The job then.
  async #moved(job: Job, workspace: Workspace, cwd: string): Promise<Job> {
    const current = { ...job, base_commit: job.target_commit };
    await this.#store.jobs.write(current);
    const mrText = (await this.#store.jobs.readMrText(job.workspace, job.ticket)) ?? '';
    if (await this.#stagedChecksFix(current)) return this.#store.job(job.workspace, job.ticket);
    if (workspace.testCommand === undefined) return this.#ready(current, cwd, workspace, mrText).then(() => this.#store.job(job.workspace, job.ticket));
    this.#tests.start(current, workspace, workspace.testCommand, { attempts: current.mr_attempts, passed: (next, at) => this.#ready(next, cwd, at, mrText), classic: true });
    return current;
  }

  // The Resume of a classic MR preparation parked on a usage limit, back in preparing_mr: its cut step replayed (mr-limit.ts). Only under the lock, in the runner.
  replayParkedMr(job: Job, pause: NonNullable<Job['paused']>): Promise<Job> {
    return this.#limit.replay(job, pause);
  }

  // The work of mark_clean, also run for a clean verdict of the review. Only under the lock. With beforeGuard (an Accept over a
  // ledger stop), what the Accept settles is written once the marked paths, the worktree and the turn are checked, just before the
  // guard, and stays whatever follows. With onAccepted (acceptGate, which checked the state), the user's Accept is recorded by it once
  // every check has passed, before the job moves on: the gate override, or the Skip.
  // With retry (sf retry, which passes the clean path's accepted paths), the state is checkRetryMr's; the Implementer is told the previous error only when an MR text turn ran.
  // Clean's checks are mr-guards.ts's prepareWorkflowClean (with options.pinned, e2eRetryPin's, no target resolved); this dispatches its outcome: the Guard Fix, the stop, or the one transition into preparing_mr.
  async prepareMr(job: Job, sensitive: string[], options: PrepareMrOptions = {}): Promise<{ state: JobState; iteration: number; branch: string }> {
    const { workspace: workspaceName, ticket } = job;
    const { onAccepted } = options;
    // A workflow claim's Clean runs as its guarded builtin (runLiveBuiltin); a refusal stops the job at its own stop.
    const guarded = await runLiveBuiltin(this.#workflowPorts(), job, 'clean', { clean: (current, paths, given) => prepareWorkflowClean(this.cleanDeps(), current, paths, { ...options, ...given }) }, { sensitive, ...(options.retry === true ? { retry: true } : {}) });
    if (guarded.kind === 'refused') {
      // from: awaiting_review, needs_human (checkPrepareMr, checkRetryMr), ready_for_human_review (moveInRunner)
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
      // from: awaiting_review, needs_human (checkPrepareMr, checkRetryMr), ready_for_human_review (moveInRunner)
      const next = await this.#store.transition(job, 'needs_human', 'fix', { code: clean.code, message: clean.message }, undefined, { by: 'rule', ...(clean.guarded === null ? {} : { workspace: { ...clean.workspace, guard: clean.guarded } }) });
      return { state: next.state, iteration: next.iteration, branch: next.branch };
    }
    if (clean.kind === 'fix') {
      // Asked before anything of the Fix is written: a workflow run's Guard Fix enters its frozen workflow's step
      // (takesGuardFix, workflow-guard-fix.ts); one that cannot take it is pinned to classic (delivery, pinGuardFix); a classic claim's changes nothing.
      const fixing = (await this.#settings.steps?.takesGuardFix?.(job)) === true ? job : await pinGuardFix(this.#workflowPorts(), job);
      const { iteration } = await this.#peers.turns.fix(fixing, clean.content, { title: 'Guard', fromStop: job.state === 'needs_human' }, { by: 'rule', workspace: { ...clean.workspace, guard: clean.guarded } });
      return { state: 'working', iteration, branch: job.branch };
    }
    const { workspace, target, afterTextTurn } = clean;
    const attempts = job.mr_attempts;
    const attempt = attempts + 1;
    // A part records the prepared commit its change now sits on, null once it is on its base.
    const onPart = job.builds_on !== null ? { builds_on_commit: target.onPart ? target.commit : null } : {};
    const offPart = sitsOnPart(job) && !target.onPart; // off the other ticket's commit: a pass of the tests there does not count here (preparationStale)
    // A workflow job's gate (workflow-dispatch-steps.ts): Clean settled, MR preparation's children begun; given the target Clean selected, saved below.
    const gated = await this.#settings.steps?.gate(job, 'prepare', { status: 'pass', target: target.commit, offPart }, { expect: ['tests', 'e2e', 'mr_text'] });
    if (gated?.go === false) {
      const stopped = await this.#store.job(workspaceName, ticket);
      return { state: stopped.state, iteration: stopped.iteration, branch: stopped.branch };
    }
    await planLaunch(job, 'mr_prep', attempt, gated?.fresh ?? null); // in a continuation's journal, staged before its state change
    const entering: Job = { ...job, target_commit: target.commit, mr_attempts: attempt, mr_conflict_turn: false, ...onPart };
    // from: ready_for_human_review (moveInRunner)
    const next = await this.#peers.start.syncTask(workspace, options.move === true ? await this.#store.transition(entering, 'preparing_mr', 'move')
      // from: awaiting_review, or needs_human: the retry and Accept or Skip (checkPrepareMr, checkAcceptGate), the Retry (checkRetryMr)
      : await this.#store.transition(entering, 'preparing_mr', 'prepare_mr', undefined, undefined, { ...options.note, by: options.retry === true ? { command: 'retry', actor: 'unknown' } : onAccepted !== undefined ? { command: 'accept', actor: 'user' } : options.note?.by ?? 'rule' }));
    // A stop of the test, e2e or capture step ran no MR text turn, and the last review's did not fault the text: the next turn is not told its error.
    const previousError = afterTextTurn && ![...TEST_CODES, ...E2E_CODES, 'last_review_failed', DASHBOARD_SCREENSHOTS_MISSING, FLOOR_UNMET].includes(job.error?.code ?? '') ? job.error?.message : undefined;
    const turn: MrTurn = { targetRef: target.ref, targetCommit: target.commit, attempt, previousError };
    // The workspace's test and e2e commands as the registry holds them now (when it cannot be read, as in hand): their runs come
    // first, outside the lock, the test command's then the e2e command's, each unless this iteration passed or was accepted;
    // then a fresh capture of a dashboard change, then the MR text turn.
    const commands = await this.#settings.resolve(workspaceName).catch(() => workspace);
    // A workflow Retry's check runs again, fresh (the gate's fresh: its record not taken as settled, no earlier pass taken over).
    // In a continuation's journal the launch mr_prep, bound to its destination or this attempt and a Retry's check.
    await journaledLaunch(next, 'mr_prep', attempt, gated?.fresh ?? null, () => continueCommandChecks(this.#tests, this.#e2e, next, workspace, commands, {
      attempts, passed: (job, at) => this.#screens.continue(job, at, false, (shown, from) => launchOrStop({ store: this.#store, locks: this.#locks, settings: this.#settings }, shown, 'mr_text', () => this.#mrText.launch(shown, from, turn))), ...(gated?.fresh !== undefined ? { retried: gated.fresh } : {}), admit: (shown, handler) => admittedLaunch({ store: this.#store, locks: this.#locks, settings: this.#settings }, shown, handler), stale: preparationStale(this.#store.jobs, this.#settings.engine, offPart), recovered: recoversOnWorkflow(this.#workflowPorts(), next), // admit: each command launch's budget admission; stale: a pass on an older merge, or on the commit a part leaves, runs again; recovered: the tests run fresh
      // The quality floor's Retry runs its tests on the job's worktree, never on the merge with the target.
      ...(gated?.onWorktree === true ? { onWorktree: true } : {}),
    }));
    return { state: next.state, iteration: next.iteration, branch: next.branch };
  }

  // A Fix saved at the job's iteration and not applied (a stop came between its file and its turn),
  // a Tests or E2E Fix above all, starts its turn as saved before MR preparation's guard and checks
  // run, so no later pass goes past it (TurnsPart.resumeFix); whether it did. Only under the lock.
  // In a continuation's journal (prepareMr) the branch staged_fix is saved first; a replay that saved another skips it.
  async #stagedChecksFix(job: Job, journal = false): Promise<boolean> {
    if (journal && ![undefined, 'staged_fix'].includes(await savedChoice(job, 'prepare'))) return false;
    if (journal && (await hasStagedFix(this.#store.jobs, job))) await journaledChoice(job, 'prepare', () => 'staged_fix');
    return (await this.#peers.turns.resumeFix?.(job)) === true;
  }

  // The replay of MR preparation whose runner ended during a check, the dashboard capture or the MR
  // text turn (a workflow job's pickup, workflow-dispatch-recovery.ts): its steps from the first not
  // settled, as prepareMr runs them, on the target it resolved; the iteration's complete published
  // capture used as it is, but one older than captureSince (the start of the cut-off preparation's or
  // capture's attempt): the capture then runs afresh; retried: a workflow Retry's check whose new
  // result is not bound yet (retriedCheck), and on a pickup (captureSince) each check whose open child its record already settles (interruptedChecks),
  // run again, fresh. Only under the lock, in the runner.
  async replayPreparation(job: Job, captureSince?: string, retried?: 'tests' | 'e2e'): Promise<void> {
    const rerun = captureSince === undefined ? [] : await interruptedChecks(this.#store.jobs, job, await (await checkpointStore(this.#workflowPorts(), job)).load().catch(() => undefined));
    const workspace = await this.#settings.resolve(job.workspace);
    const turn: MrTurn = { targetRef: targetBranch(job), targetCommit: job.target_commit!, attempt: job.mr_attempts, previousError: undefined };
    if (await this.#stagedChecksFix(job)) return;
    const reuse = captureSince === undefined || (await capturedSince(this.#store.jobs, job, workspace, captureSince));
    await continueCommandChecks(this.#tests, this.#e2e, job, workspace, workspace, {
      attempts: job.mr_attempts, passed: (current, at) => this.#screens.continue(current, at, reuse, (shown, from) => launchOrStop({ store: this.#store, locks: this.#locks, settings: this.#settings }, shown, 'mr_text', () => this.#mrText.launch(shown, from, turn))), ...(retried !== undefined ? { retried } : {}), rerun, admit: (shown, handler) => admittedLaunch({ store: this.#store, locks: this.#locks, settings: this.#settings }, shown, handler), stale: staleCheck(this.#store.jobs, this.#settings.engine), recovered: recoversOnWorkflow(this.#workflowPorts(), job), // on the saved target
    });
  }

  // The replay at the paired screenshots or the evidence check after them (a workflow job's pickup, a visual Retry): the MR
  // draft the turn left validated again without another MR text turn, and the walk goes on from the cursor (mrIdle's gate: a
  // published capture settled, else captured). The outcome stands for the turn that wrote the draft. A Retry of Commit comes
  // through here too: a conflict's Fix that a stop left saved goes on first, without another commit. Only under the lock, in the runner.
  async replayVisual(job: Job): Promise<void> {
    if (await this.#stagedChecksFix(job)) return;
    this.#peers.turns.session(job, await this.#settings.resolve(job.workspace));
    const live = this.#sessions.live.get(`${job.workspace}/${job.ticket}`)!;
    live.mr ??= { targetRef: targetBranch(job) };
    await this.mrIdle(job, live, { ok: true, sessionId: job.session_id ?? '', text: '', denials: [], startedAt: now(), result: {} as Extract<IdleOutcome, { ok: true }>['result'] });
  }

  // The hand-over of a prepared job: a workflow claim's runs as its guarded builtin (runLiveBuiltin). A refusal is the
  // hand-over's failure with its own stop (builtinStop); an attempt no longer current is interrupted (nothing handed over).
  async #guardedHandOver(ready: Job, at: Workspace, content: MrContent, attempt?: DeliveryAttempt): ReturnType<MrHandover['handOver']> {
    const guarded = await runLiveBuiltin(this.#workflowPorts(), ready, 'handover', { handover: (current, workspace, given, own) => this.#peers.handover.handOver(current, workspace, given, own) },
      { content, ...(attempt !== undefined ? { attempt } : {}) }, { workspace: at });
    if (guarded.kind === 'classic') return this.#peers.handover.handOver(ready, at, content, attempt);
    if (guarded.kind === 'done') return guarded.value as Awaited<ReturnType<MrHandover['handOver']>>;
    const error = guarded.kind === 'refused' ? await builtinStop(this.#workflowPorts(), ready, guarded) : { code: 'handover_interrupted', message: 'The hand-over\'s attempt is no longer the job\'s current one; nothing was handed over.' };
    return { ok: false, job: ready, error };
  }

  // A refused hand-over's Retry (workflow-guarded-retry.ts), under the job's lock: the prepared job back to
  // ready_for_human_review, then its guarded hand-over again: handed over, a refusal again its stop, any other failure
  // its handoff_skipped (as the classic hand-over leaves one).
  async #handOverAgain(held: Job): Promise<{ state: JobState; iteration: number; branch: string }> {
    // from: needs_human (checkGuardedRetry: a refused hand-over, its commit prepared)
    const ready = await this.#store.transition(held, 'ready_for_human_review', 'repair_handover', undefined, undefined, { by: { command: 'retry', actor: 'unknown' } });
    const content = await this.mrContent(ready);
    const outcome = await this.#guardedHandOver(ready, await this.#settings.resolve(ready.workspace), content);
    const next = outcome.ok
      // from: ready_for_human_review (repair_handover above; handOver keeps the state)
      ? await this.#store.transition(outcome.job, 'handed_over', 'hand_over', undefined, [content.title])
      : ['handover_interrupted', DESIGN_PROOF_REQUIRED].includes(outcome.error.code) || builtinRefusalStop(outcome.error)
        // from: ready_for_human_review (repair_handover above; handOver keeps the state)
        ? await this.#store.transition(outcome.job, 'needs_human', 'hand_over', outcome.error)
        : await this.#store.jobs.write({ ...outcome.job, handoff_skipped: outcome.error }).then(() => outcome.job);
    return { state: next.state, iteration: next.iteration, branch: next.branch };
  }

  // The ports of the workflow's side the guarded builtins, their holds and the guarded Retry read.
  #workflowPorts(): WorkflowPorts {
    return { store: this.#store, locks: this.#locks, settings: this.#settings };
  }

  // What Clean's checks (mr-guards.ts's prepareWorkflowClean) read and run here; the workflow's Clean builtin takes the same.
  cleanDeps(): CleanDeps {
    return {
      store: this.#store, locks: this.#locks, settings: this.#settings, sessions: this.#sessions, checkPrepare: (job, accepted) => this.checkPrepareMr(job, accepted),
      checkRetry: (job) => this.checkRetryMr(job), unaccepted: (job, sensitive) => this.#peers.reviews.unaccepted(job, sensitive), stagedFix: (job) => this.#stagedChecksFix(job, true),
    };
  }

  // The guard's check before a push or a merge request the factory makes (mr-guards.ts's checkPushGuard).
  #checkGuard(job: Job, workspace: Workspace, commit: string | undefined): Promise<void> {
    return checkPushGuard(this.#store.jobs, this.#settings, job, workspace, commit);
  }

  // The user's approve: the branch the factory prepared at Clean is pushed. Nothing is committed
  // or rebased here; a tip that moved since is refused unless asIs. With delivery (pushEffect), the
  // push is its attempt, and a job that is no longer the one it began on is refused (#checkOrigin).
  // approval: the run and the commit the request approved (the delivery's, else the user's); a workflow
  // claim pushes nothing without one (#prepareApprovedPush), and none is ever built from the job.
  approve(workspaceName: string, ticket: string, asIs = false, delivery?: PushDelivery, given?: PushApproval): Promise<MrOutcome> {
    const approval = delivery?.approval ?? given;
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      // Refused at once in a state approve does not take; checked again once the runner has ended.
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

  // A push of a workflow claim as its guarded push builtin (runLiveBuiltin, before anything is sent): its frozen binding,
  // capability and inputs (the request, the attempt and the approval) checked, then send. A refusal is the push's error
  // (builtin_unavailable, the job unchanged); an attempt no longer current sends nothing (invalid_state). A classic claim,
  // and a workflow that runs no push step, push as they always did. Only under the lock.
  async #guardedPush(job: Job, workspace: Workspace, request: PushRequest, approval: PushApproval | undefined, supplied: DeliveryAttempt | undefined, send: (attempt: DeliveryAttempt | undefined) => Promise<MrOutcome>): Promise<MrOutcome> {
    // No approval, or one that is not of this run and of the commit the push would send (#commitToSend), is
    // push_approval_required before the push builtin's own checks, naming that commit; #prepareApprovedPush
    // compares it again with the commit actually sent. A tip that cannot be read: the run and the form only.
    const sends = job.engine === 'workflow' ? await this.#commitToSend(job, workspace.workCheckout, request) : undefined;
    checkPushApproval(job, sends, approval, sends !== undefined);
    const attempt = supplied ?? openAttempt();
    const guarded = await runLiveBuiltin(this.#workflowPorts(), job, 'push', { push: (_job, _request, given) => send(given) }, { request, attempt, ...(approval !== undefined ? { approval } : {}) });
    if (guarded.kind === 'classic') return send(supplied);
    if (guarded.kind === 'done') return guarded.value as MrOutcome;
    if (guarded.kind === 'refused') throw new FactoryError(guarded.code, `${guarded.message} (${guarded.refusal.reason})`);
    throw new FactoryError('invalid_state', `The push of ${job.workspace}/${job.ticket} is no longer the job's current step; nothing was sent.`);
  }

  // The commit a push would send, as #approve resolves it: the prepared commit (a tip that moved is branch_changed
  // there), the branch's tip for a push as it is, a handed-over branch's commit (#handedOverPush); none when the tip
  // cannot be read (#approve refuses it: branch_missing).
  async #commitToSend(job: Job, checkout: string, request: PushRequest): Promise<string | undefined> {
    if (job.state !== 'handed_over' && !(request.kind === 'approve' && request.asIs)) return job.prepared_commit ?? undefined;
    const tip = (await runGit(checkout, ['rev-parse', '--verify', '--quiet', `refs/heads/${job.branch}`])).stdout.toString('utf8').trim();
    if (tip === '') return undefined;
    return job.state === 'handed_over' ? (await this.#handedOverPush(job, checkout, tip)).commit : tip;
  }

  // The push's explicit approval, under the lock, just before the send (mr-guards.ts's checkPushApproval).
  #prepareApprovedPush(job: Job, commit: string, approval: PushApproval | undefined): void {
    checkPushApproval(job, commit, approval);
  }

  // A push of a delivery's attempt only on the job and the iteration it began on (invalid_state).
  #checkOrigin(job: Job, delivery: PushDelivery | undefined): void {
    if (delivery !== undefined && (job.created_at !== delivery.job.created_at || job.iteration !== delivery.job.iteration)) {
      throw new FactoryError('invalid_state', `The push of ${job.workspace}/${job.ticket} was asked for iteration ${delivery.job.iteration} of the job created at ${delivery.job.created_at}; the job is now iteration ${job.iteration} of ${job.created_at}.`);
    }
  }

  // The push writes a job no runner may write at the same time: the job's runner has ended (it
  // exits once the job waits for the user) and no request (sf say, a fix) waits for one;
  // runner_active otherwise. Only under the lock, under which every request is queued.
  async settled(workspaceName: string, ticket: string): Promise<void> {
    if (!(await this.#runner.serveRunners().settled(workspaceName, ticket))) {
      throw new FactoryError('runner_active', `The runner of ${workspaceName}/${ticket} is running a request (sf say or a fix); wait for the job to wait for you again.`);
    }
  }

  // The job's prepared branch can be pushed: ready_for_human_review, handed_over, or
  // needs_human after a push that failed (the worktree is kept until the push).
  #approvable(job: Job): boolean {
    return job.state === 'ready_for_human_review' || job.state === 'handed_over' || (job.state === 'needs_human' && job.prepared_commit !== null);
  }

  #checkApprovable(job: Job, command: string): void {
    // A cut-off step of the hand-over is repaired first; a delivery without its design proof takes only Restart and Abort.
    if (job.handover !== undefined && job.handover.step !== null) throw cutOffError(job, job.handover.step);
    refuseDesignHold(job);
    if (!this.#approvable(job)) throw new FactoryError('invalid_state', `${command} needs ready_for_human_review (the branch prepared at Clean); the job is ${job.state}.`);
  }

  // Refuses the push of a job that builds on a ticket not merged yet (builds_on_not_merged), or whose change still
  // sits on that ticket's prepared commit once it is merged (builds_on_not_moved: the move onto the base comes first).
  async #checkBuildsOnMerged(job: Job, checkout: string): Promise<void> {
    const buildsOn = job.builds_on;
    const refusal = buildsOn === null ? undefined : !(await ticketMerged(this.#store.jobs, { workspace: job.workspace, ticket: buildsOn }, checkout)) ? notMerged(job.ticket, buildsOn) : sitsOnPart(job) ? notMoved(job.ticket, buildsOn, job.base) : undefined;
    if (refusal !== undefined) throw refusal;
  }

  // The push of approve. With open (sf mr create from ready_for_human_review), the merge request
  // is opened after the push and before the job moves to pushed, so the one notification carries
  // its link; a merge request that fails to open leaves the job pushed, with the failure in the
  // outcome. A job that builds on a ticket not merged yet is refused (builds_on_not_merged): nothing
  // of it is pushed before that ticket is merged, nor before the job is moved onto the base (builds_on_not_moved);
  // a continuing job, only while its merge request is open (continues_no_open_mr). The send is one
  // push attempt: supplied (pushEffect), else opened just before it. Only under the lock.
  // approval: the push's explicit approval (#prepareApprovedPush), checked once the commit to send is known.
  async #approve(job: Job, workspace: Workspace, asIs: boolean, open?: { forge: Forge; content: MrContent }, supplied?: DeliveryAttempt, landingId?: string, approval?: PushApproval): Promise<MrOutcome> {
    const { workspace: workspaceName, ticket } = job;
    const checkout = workspace.workCheckout;
    await this.#checkBuildsOnMerged(job, checkout);
    const tipResult = await runGit(checkout, ['rev-parse', '--verify', '--quiet', `refs/heads/${job.branch}`]);
    const tip = tipResult.stdout.toString('utf8').trim();
    if (tipResult.code !== 0 || tip === '') throw new FactoryError('branch_missing', `The branch ${job.branch} no longer exists in the checkout.`);
    const plan = job.state === 'handed_over' ? await this.#handedOverPush(job, checkout, tip) : { commit: tip, source: undefined, message: undefined };
    // Full object IDs only, on every explicit Approve and Create MR, before anything is sent.
    checkPushOids(job, plan.commit);
    if (job.state !== 'handed_over' && tip !== job.prepared_commit && !asIs) {
      throw new FactoryError('branch_changed', `The tip of ${job.branch} is ${tip.slice(0, 12)}, not the prepared ${(job.prepared_commit ?? '').slice(0, 12)}: it was edited by hand. Approve with --as-is to push it as it is.`);
    }
    this.#prepareApprovedPush(job, plan.commit, approval);
    // The very commit to push, as it is or not, is the one its design proof passed (the push sends this OID); a refusal leaves the job as it is.
    await checkDelivered(this.#store.jobs, job, plan.commit, checkout);
    // The MR text the push and the merge request carry; a handed-over branch the user
    // pushes with their own commits carries theirs.
    if (!(job.state === 'handed_over' && plan.source === undefined)) {
      await this.#screen.checkMrText(job, workspace, checkout, job.state === 'handed_over' ? job.handover!.saved : job.prepared_commit);
    }
    // The guard on every push the factory makes, --as-is included.
    await this.#checkGuard(job, workspace, plan.commit);
    await checkContinuesOpen(job, async () => open?.forge ?? this.#forge(job, workspace));
    // A recovered pushed branch: its one Clean commit, the same open merge request (on the workflow engine still of this branch and base) and origin's branch checked before the plain push.
    const recovered = await landsRecovered(this.#workflowPorts(), job, landingId);
    await checkRecoveryPush({ forge: async () => open?.forge ?? this.#forge(job, workspace), gitLocked: (work) => this.#locks.gitLocked(workspaceName, work) }, job, checkout, plan.commit, recovered);
    // The commit the checks above read is what is pushed, by its OID, so neither a branch nor a saved ref that moved on since is
    // published unchecked; a handed-over job's saved ref must still hold it. Every refusal up to the send records nothing: the push
    // attempt (one opened just before the send, unless the caller supplied its own) is recorded only once the send
    // began, its observed outcome before anything else (the merge request on the host included).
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
        // The checkout, the record, the saved ref and the config stay; Approve can be retried.
        const kept: Job = { ...job, error: pushFailure };
        await this.#store.jobs.write(kept);
        this.#notice.announce(kept, []);
        return { state: kept.state, branch: kept.branch, error: pushFailure };
      }
      // from: ready_for_human_review, needs_human (#approvable; handed_over keeps its state above)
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
      // The worktree stays until the push; a failure keeps its path for the next action.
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
        // A branch recovered on the workflow engine: the push updated its request, looked up again; none is opened in its place.
        opened = recovered ? await recoveryRequest(open.forge, job) : await this.#openMr(job, open.forge, open.content);
      } catch (error) {
        failure = mrFailure(error);
      }
    }
    const mr = opened === undefined ? job.mr : { host: opened.host, number: opened.number, url: opened.url, state: opened.state };
    const lines = [title, ...(opened !== undefined ? [`Merge request #${opened.number}: ${opened.url}`] : link !== undefined ? [link] : [])];
    // from: ready_for_human_review, handed_over, needs_human (#approvable)
    const { landing_recovery: _recovered, ...settled } = after; // a recovery's record goes with its push
    const pushed = await this.#store.transition({ ...settled, prepared_commit: plan.commit, mr }, 'pushed', 'push', undefined, lines, landingId === undefined ? undefined : { by: 'rule', note: 'auto_land: push' }); // the landing's push: by rule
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

  // What Approve pushes of a handed-over job, from the branch's tip T in the checkout: the
  // saved commit when the user did not commit (T is B), the user's commits when they descend from
  // B, else branch_changed.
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

  // The MR text as the merge request's title and body: the same message as the job's commit (mrMessage).
  async mrContent(job: Job): Promise<MrContent> {
    const text = await this.#store.jobs.readMrText(job.workspace, job.ticket);
    if (text === undefined || text.trim() === '') {
      throw new FactoryError('mr_text_missing', `The job ${job.workspace}/${job.ticket} has no MR text to open a merge request with.`);
    }
    return mrMessage(text);
  }

  // The Forge of the job's workspace (its checkout's origin); refused when the job's merge request
  // is on another host than the origin now is.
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

  #mrEvent(job: Job, action: MrAction, landingId?: string): Promise<void> { // landingId: the automatic landing's, marked on the event (landingStore)
    return writeMrEvent(landingId === undefined ? this.#store : landingStore(this.#store, landingId), job, action);
  }

  // sf mr create: opens the merge request of a pushed job on the Git host, or reuses the
  // one already open for the branch; from ready_for_human_review it is approve (the push) and then
  // the merge request, in one action. The host and its token are checked before anything is pushed.
  // With delivery (pushEffect), the combined push is its attempt (the host-only create pushes nothing
  // and records nothing), and a job that is no longer the one it began on is refused.
  // approval: as approve's (the delivery's: the automatic landing's, under the user's standing delegation; else the user's).
  createMergeRequest(workspaceName: string, ticket: string, delivery?: PushDelivery, landingId?: string, given?: PushApproval): Promise<MrOutcome> {
    const approval = delivery?.approval ?? given;
    return lockedJob(this.#locks, { workspace: workspaceName, ticket }, async () => {
      // On a ticket the automatic landing owns, its own only (landingId; landing_in_progress otherwise).
      await checkLandingFence(this.#settings.config.stateDir, workspaceName, ticket, landingId);
      // A job that approve would push: its runner has ended first.
      if (this.#approvable(await this.#store.job(workspaceName, ticket))) {
        await this.settled(workspaceName, ticket);
      }
      const job = await this.#store.job(workspaceName, ticket);
      // A recovered revision's landing that is pushed already: its request looked up again, none opened.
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
      if (job.mr?.state === 'merged' && !(combined && recoversOnWorkflow(this.#workflowPorts(), job))) { // a recovered push's is refused by checkRecoveryPush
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

  // The Merge request screen: the MR text as the user sees it, its Save and its Reset.
  mergeRequestView(workspaceName: string, ticket: string): Promise<MrView | undefined> {
    return this.#screen.mergeRequestView(workspaceName, ticket);
  }

  saveMr(workspaceName: string, ticket: string, input: MrInput): Promise<MrSaved> {
    return this.#screen.saveMr(workspaceName, ticket, input);
  }

  resetMr(workspaceName: string, ticket: string): Promise<MrSaved> {
    return this.#screen.resetMr(workspaceName, ticket);
  }

  // sf mr merge: merges the job's open merge request through the host's API (no push, no
  // force), after the merge check of a workspace with a test command (src/merge-check.ts). The
  // host's refusal (conflicts, failing required checks, a draft) comes back as mr_not_mergeable
  // with its reason, and nothing changes. After the merge, the pushed branch is deleted on the
  // host; a deletion that fails keeps the branch, with the reason, and leaves the merge as it is.
  // The landing and the host's merge time: src/execution/mr-landing.ts. The automatic landing's merge (landing: its id, the attempted
  // commit and the check's observer), on a ticket it owns (its own only), merges the attempted commit only (checkLandingHead).
  mergeMergeRequest(workspaceName: string, ticket: string, landing?: { id: string; sha: string; onOutcome?: (observed: MergeCheckObservation) => void }): Promise<{ state: JobState; branch: string; mr: JobMr; remote_branch: RemoteBranch }> {
    return this.#mergeChecks.merge(workspaceName, ticket, async (job) => {
      await checkLandingFence(this.#settings.config.stateDir, workspaceName, ticket, landing?.id);
      checkLandingHead(landing, job.prepared_commit, `The prepared commit of ${workspaceName}/${ticket}`);
      return this.#forge(job);
    }, async (job, forge, head) => {
      checkLandingHead(landing, head ?? landing?.sha ?? null, `The head the merge check tested (${head})`); // none without a check
      // A recovered revision's request, retargeted while the check ran: its merge into that base was never checked.
      if (landing !== undefined && (await landsRecovered(this.#workflowPorts(), job, landing.id))) await recoveryRequest(forge, job);
      return landMergeRequest({ store: landing === undefined ? this.#store : landingStore(this.#store, landing.id), notice: this.#notice }, job, forge, landing?.sha ?? head);
    }, landing?.onOutcome !== undefined ? { onOutcome: landing.onOutcome } : {});
  }

  // sf mr status, and whether the merge request actions are on (src/execution/mr-host.ts).
  mergeRequestStatus(workspaceName: string, ticket: string): Promise<MrStatusOutcome> {
    return this.#hostReads.status(workspaceName, ticket);
  }

  mergeRequestHost(workspaceName: string): Promise<{ host: ForgeKind | null; reason: string | null }> {
    return this.#hostReads.host(workspaceName);
  }
}
